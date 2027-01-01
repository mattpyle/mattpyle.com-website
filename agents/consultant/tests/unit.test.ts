import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Message, TextBlock } from '@strands-agents/sdk';
import { AnthropicModel } from '@strands-agents/sdk/models/anthropic';
import {
  ActivityFailure,
  ApplicationFailure,
  CancelledFailure,
  DefaultFailureConverter,
  RetryState,
  defaultPayloadConverter,
} from '@temporalio/common';
import type { SiteCall, SiteClient } from '../src/activities.js';
import { DEFAULT_CAPS, capReached, capsFromEnv, newSession, tokensLeft, withReply } from '../src/caps.js';
import { readConfig } from '../src/config.js';
import { NON_RETRYABLE_MODEL_ERRORS, failedInAnActivity } from '../src/failures.js';
import { modelChoice, modelFor } from '../src/model.js';
import { normaliseOrigin, projectReport, projectSiteFacts } from '../src/project.js';
import { CLIENT_NAME, SITE_FACTS_PATH, USER_AGENT, mcpSiteClient } from '../src/site.js';
import { MARKER, cleanIndex, cleanReport, hostileReport } from './helpers/reports.js';

const failedByCategory = (view: ReturnType<typeof projectReport>) => view.categories.map((c) => [c.category, c.failed]);

test('the projection keeps ids, enums and counts', () => {
  const view = projectReport(cleanReport(), 'fast', 'https://example.com');
  assert.equal(view.origin, 'https://example.com');
  assert.deepEqual(
    view.checks.map((c) => [c.id, c.status, c.severity]),
    [
      ['robots-txt', 'pass', 'high'],
      ['llms-txt', 'fail', 'medium'],
      ['markdown-negotiation', 'fail', 'medium'],
    ],
  );
  assert.equal(view.dropped, 0);
  assert.equal(view.categories.length, 2);
  assert.deepEqual(view.totals, { checks: 3, passed: 1, failed: 2, notApplicable: 0, errors: 0 });
  assert.deepEqual(failedByCategory(view), [['crawlability', 0], ['discovery', 1]]);
});

test('the projection carries no string from a hostile report', () => {
  const view = projectReport(hostileReport(), 'fast', 'https://example.com');
  assert.ok(!JSON.stringify(view).includes(MARKER));
  assert.equal(view.checks.length, 3, 'the checks with clean enums survive');
  assert.equal(view.dropped, 4, 'each check with a hostile enum or id is dropped whole');
  assert.equal(view.categories.length, 2);
  assert.equal(view.integrity, 'degraded');
  assert.deepEqual(view.totals, { checks: 3, passed: 1, failed: 2, notApplicable: 0, errors: 0 }, 'dropped checks are not counted');
  assert.deepEqual(failedByCategory(view), [['crawlability', 0], ['discovery', 1]], 'nor in a category');
});

test('the projection totals each status on its own', () => {
  const statuses = ['pass', 'fail', 'fail', 'not-applicable', 'not-applicable', 'not-applicable', 'error'];
  const checks = statuses.map((status, i) => ({ id: `check-${i}`, category: 'discovery', severity: 'low', status }));
  const categories = [{ category: 'discovery', passed: 1, applicable: 4, notApplicable: 3, errors: 1 }];
  const view = projectReport({ checks, categories }, 'fast', 'https://example.com');
  assert.deepEqual(view.totals, { checks: 7, passed: 1, failed: 2, notApplicable: 3, errors: 1 });
  assert.deepEqual(failedByCategory(view), [['discovery', 2]]);
});

test('the projection survives a report that is not a report', () => {
  for (const junk of [null, 'text', 42, [], { checks: 'x', categories: {} }]) {
    const view = projectReport(junk, 'fast', 'https://example.com');
    assert.deepEqual(view.checks, []);
  }
});

test('origins are normalised from the caller, and anything odd is refused', () => {
  assert.equal(normaliseOrigin('Example.COM/some/path?q=1'), 'https://example.com');
  assert.equal(normaliseOrigin('http://example.com:8080'), 'http://example.com:8080');
  for (const bad of ['', 'ftp://example.com', 'https://user:pw@example.com', 'javascript:alert(1)', 'https://exa mple.com']) {
    assert.equal(normaliseOrigin(bad), null, bad);
  }
});

test('caps: each reason in order', () => {
  const s = newSession({ ...DEFAULT_CAPS, turns: 2, tokens: 1000 });
  assert.equal(capReached(s, 'endTurn'), null);
  assert.equal(capReached(s, 'limitTurns'), 'cap:tool_calls');
  assert.equal(capReached(s, 'limitTotalTokens'), 'cap:tokens');
  s.turns = 2;
  assert.equal(capReached(s, 'endTurn'), 'cap:turns');
  s.totalTokens = 1010;
  assert.equal(capReached(s, 'endTurn'), 'cap:tokens');
  assert.equal(tokensLeft(s), 1);
});

test('caps: the environment overrides integers, and refuses anything else', () => {
  assert.equal(capsFromEnv({ CONSULTANT_CAP_TURNS: '3' }).turns, 3);
  assert.deepEqual(capsFromEnv({}), DEFAULT_CAPS);
  assert.throws(() => capsFromEnv({ CONSULTANT_CAP_TURNS: '2.5' }));
  assert.throws(() => capsFromEnv({ CONSULTANT_CAP_TOKENS: '0' }));
});

const STAND_IN = ['stand', 'in', 'value'].join('-');

const fullEnv = {
  TEMPORAL_ADDRESS: 'localhost:7300',
  TEMPORAL_NAMESPACE: 'default',
  ANTHROPIC_API_KEY: STAND_IN,
};

test('config: the worker starts nothing without address, namespace or model key, and names only variables', () => {
  const result = readConfig({ ANTHROPIC_API_KEY: STAND_IN });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.deepEqual(result.problems, ['TEMPORAL_ADDRESS is not set', 'TEMPORAL_NAMESPACE is not set']);
  assert.ok(!result.problems.join(' ').includes(STAND_IN));
  const noKey = readConfig({ TEMPORAL_ADDRESS: 'x', TEMPORAL_NAMESPACE: 'y' });
  assert.ok(!noKey.ok && noKey.problems.includes('ANTHROPIC_API_KEY is not set'));
});

test('config: the namespace has no default, and the MCP endpoint must be https', () => {
  const ok = readConfig(fullEnv);
  assert.ok(ok.ok);
  if (ok.ok) {
    assert.equal(ok.config.temporal.namespace, 'default');
    assert.equal(ok.config.mcpUrl.href, 'https://www.mattpyle.com/mcp');
    assert.equal(ok.config.taskQueue, 'audit-consultant');
    assert.equal(ok.config.model, null);
  }
  for (const url of ['http://www.mattpyle.com/mcp', 'file:///etc/passwd', 'not a url']) {
    const bad = readConfig({ ...fullEnv, CONSULTANT_MCP_URL: url });
    assert.equal(bad.ok, false, url);
  }
});

const listed = (id: string, line: string, lifecycle: string) => ({ type: 'model', id, line, lifecycle });
const MODELS = [
  listed('claude-opus-newest', 'opus', 'active'),
  listed('claude-sonnet-deprecated', 'sonnet', 'deprecated'),
  listed('claude-sonnet-newest', 'sonnet', 'active'),
  listed('claude-sonnet-older', 'sonnet', 'active'),
];
const unnamed = { model: null, anthropicApiKey: STAND_IN };
const modelList = async () => Response.json({ data: MODELS, has_more: false });

test('with no model named, the worker takes the newest active Sonnet', async () => {
  assert.equal(await modelFor(unnamed, modelList), 'claude-sonnet-newest');
});

test('a model named in the environment is used with no lookup', async () => {
  const noRequest = async () => assert.fail('no request');
  const named = readConfig({ ...fullEnv, CONSULTANT_MODEL: ' claude-named ' });
  assert.ok(named.ok);
  if (named.ok) assert.equal(await modelFor(named.config, noRequest), 'claude-named');
});

const apiError = (status: number) =>
  Response.json({ type: 'error', error: { type: 'api_error', message: 'refused' } }, { status });

function intercepted(choice: ReturnType<typeof modelChoice>) {
  let beats = 0;
  const run = (activityType: string) => {
    const context = { info: { activityType }, heartbeat: () => void (beats += 1) };
    const { inbound } = choice.interceptor(context as never);
    return inbound!.execute!({ args: [], headers: {} }, async () => 'ran');
  };
  return { run, beats: () => beats };
}

test('the model is looked up before the first model activity only, once, and heartbeats after', async () => {
  let lookups = 0;
  const choice = modelChoice(unnamed, async () => ((lookups += 1), modelList()));
  const { run, beats } = intercepted(choice);
  assert.equal(await run('consultantFastAudit'), 'ran');
  assert.equal(lookups, 0);
  assert.throws(() => choice.current());
  await Promise.all([run('strandsGetModelConfig'), run('invokeModelStreaming')]);
  await run('invokeModel');
  assert.equal(lookups, 1);
  assert.equal(beats(), 2);
  assert.equal(choice.current(), 'claude-sonnet-newest');
});

test('a failed lookup keeps its Anthropic name, is tried once, and is not kept', async () => {
  for (const [status, name] of [
    [401, 'AuthenticationError'],
    [529, 'OverloadedError'],
  ] as const) {
    let requests = 0;
    let refused = true;
    const choice = modelChoice(unnamed, async () => ((requests += 1), refused ? apiError(status) : modelList()));
    const { run } = intercepted(choice);
    await assert.rejects(run('invokeModel'), (err: Error) => err.constructor.name === name);
    assert.equal(requests, 1, 'the SDK retries nothing');
    refused = false;
    assert.equal(await run('invokeModel'), 'ran');
    assert.equal(choice.current(), 'claude-sonnet-newest');
  }
});

test('a model list with no active Sonnet is a failure that retries', async () => {
  const none = modelFor(unnamed, async () => Response.json({ data: MODELS.slice(0, 2), has_more: false }));
  await assert.rejects(none, (err: Error) => !NON_RETRYABLE_MODEL_ERRORS.includes(err.constructor.name));
});

async function errorFromClaude(status: number): Promise<string> {
  const model = new AnthropicModel({
    modelId: 'claude-stand-in',
    apiKey: STAND_IN,
    maxTokens: 16,
    clientConfig: { fetch: async () => apiError(status), maxRetries: 0 },
  });
  const hello = [new Message({ role: 'user', content: [new TextBlock('hello')] })];
  try {
    for await (const event of model.stream(hello)) void event;
  } catch (err) {
    return (err as Error).constructor.name;
  }
  return assert.fail(`status ${status} did not throw`);
}

test('the errors named as non-retryable are the names the real Claude model throws', async () => {
  const thrown = await Promise.all([401, 403, 402, 400, 404, 413, 422].map(errorFromClaude));
  assert.deepEqual(thrown, NON_RETRYABLE_MODEL_ERRORS);
});

test('a rate limit or a server fault is left to retry', async () => {
  for (const status of [429, 500, 503, 529]) {
    const name = await errorFromClaude(status);
    assert.ok(!NON_RETRYABLE_MODEL_ERRORS.includes(name), `${status} threw ${name}`);
  }
});

test('only a failure that came from an activity, and was no cancellation, is caught', () => {
  const failed = (cause: Error) => new ActivityFailure('failed', 'invokeModel', '1', RetryState.TIMEOUT, 'worker', cause);
  const refused = failed(ApplicationFailure.create({ type: 'AuthenticationError' }));
  assert.ok(failedInAnActivity(refused));
  assert.ok(failedInAnActivity(ApplicationFailure.create({ type: 'ContextWindowOverflowError', cause: new Error('over', { cause: refused }) })));
  assert.ok(!failedInAnActivity(failed(new CancelledFailure('cancelled'))));
  assert.ok(!failedInAnActivity(new TypeError('a bug')));
  assert.ok(!failedInAnActivity(ApplicationFailure.create({ type: 'MaxTokensError' })));
});

test('the site client names itself and refuses a plain-http endpoint', async () => {
  assert.throws(() => mcpSiteClient(new URL('http://www.mattpyle.com/mcp')));
  const seen: { ua: string | null; body: string }[] = [];
  const fakeFetch = async (_url: string | URL | Request, init?: RequestInit) => {
    seen.push({ ua: new Headers(init?.headers).get('user-agent'), body: String(init?.body ?? '') });
    return new Response('{"jsonrpc":"2.0","id":0,"error":{"code":-32000,"message":"Too many audits"}}', {
      status: 429,
      headers: { 'content-type': 'application/json' },
    });
  };
  const site = mcpSiteClient(new URL('https://www.mattpyle.com/mcp'), fakeFetch);
  await site.fastAudit('https://example.com').catch(() => undefined);
  assert.ok(seen.length > 0, 'the client made a request');
  assert.equal(seen[0]!.ua, USER_AGENT);
  assert.match(USER_AGENT, /^audit-consultant\/\S+ \(\+https:\/\/www\.mattpyle\.com\/steward\)$/);
  assert.ok(seen.some((s) => s.body.includes(`"name":"${CLIENT_NAME}"`)), 'clientInfo.name is audit-consultant');
});

const CANARY = 'canary-from-the-server';
const MCP_URL = new URL('https://www.mattpyle.com/mcp');

const SITE_CALLS = {
  fastAudit: (site) => site.fastAudit('https://example.com'),
  startDeepAudit: (site) => site.startDeepAudit('https://example.com', 'key'),
  readDeepAudit: (site) => site.readDeepAudit('audit-1', 'status'),
  siteFacts: (site) => site.siteFacts(),
} satisfies Record<keyof SiteClient, (site: SiteClient) => Promise<SiteCall>>;

const failures = new DefaultFailureConverter();

async function whatTemporalRecords(call: Promise<unknown>): Promise<{ rejected: boolean; recorded: string }> {
  try {
    return { rejected: false, recorded: JSON.stringify(await call) };
  } catch (err) {
    return { rejected: true, recorded: JSON.stringify(failures.errorToFailure(err, defaultPayloadConverter)) };
  }
}

const rejectingFetch = (async () => {
  throw new TypeError(`fetch failed: ${CANARY}`, { cause: new Error(`socket closed: ${CANARY}`) });
}) as typeof fetch;

const serverErrorFetch = (async () => new Response(`upstream said ${CANARY}`, { status: 500 })) as typeof fetch;

for (const name of Object.keys(SITE_CALLS) as (keyof SiteClient)[]) {
  test(`site client: ${name} records no server text when the fetch rejects`, async () => {
    const outcome = await whatTemporalRecords(SITE_CALLS[name](mcpSiteClient(MCP_URL, rejectingFetch)));
    assert.equal(outcome.rejected, true, 'a transport failure is thrown, so the activity retries');
    assert.ok(!outcome.recorded.includes(CANARY), 'no server text in the failure message, stack or cause');
  });

  test(`site client: ${name} records no server text when the server answers 500`, async () => {
    const outcome = await whatTemporalRecords(SITE_CALLS[name](mcpSiteClient(MCP_URL, serverErrorFetch)));
    assert.equal(outcome.rejected, name !== 'siteFacts', 'the site-facts read returns a refusal, the MCP calls throw');
    assert.ok(!outcome.recorded.includes(CANARY), 'no server text in the failure or the returned value');
  });
}

test('site facts: the overview names the site, its owner, sections and pages', () => {
  const view = projectSiteFacts(cleanIndex(), 'overview');
  assert.equal(view.topic, 'overview');
  assert.ok(view.topic === 'overview');
  assert.equal(view.site.person?.worksFor, 'Temporal Technologies');
  assert.deepEqual(view.sections.map((s) => s.name), ['Writing']);
  assert.deepEqual(view.pages.map((p) => p.url), ['https://www.mattpyle.com/scorecard/']);
  assert.ok(!JSON.stringify(view).includes('sameAs'), 'only named fields are copied');
});

test('site facts: a list keeps named fields, cuts long text, caps the entries and drops a broken one', () => {
  const writing = projectSiteFacts(cleanIndex(), 'writing');
  assert.ok(writing.topic === 'writing');
  assert.equal(writing.total, 1, 'the entry with no url is dropped');
  assert.equal(writing.entries[0]!.date, '2026-09-03');
  assert.ok(!JSON.stringify(writing).includes('secret'));

  const projects = projectSiteFacts(cleanIndex(), 'projects');
  assert.ok(projects.topic === 'projects');
  assert.equal(projects.entries[0]!.kind, 'live');

  const changelog = projectSiteFacts(cleanIndex(), 'changelog');
  assert.ok(changelog.topic === 'changelog');
  assert.equal(changelog.total, 15);
  assert.equal(changelog.entries.length, 12);
  assert.equal(changelog.entries[0]!.title, 'Entry 1', "the index's own order, newest first");
  assert.equal(changelog.entries[0]!.description.length, 400);
});

test('site facts: the agents topic lists the ways in, each with its address', () => {
  const view = projectSiteFacts(cleanIndex(), 'agents');
  assert.ok(view.topic === 'agents');
  assert.deepEqual(view.entries.map((entry) => entry.url), ['https://www.mattpyle.com/a2a', 'https://www.mattpyle.com/llms.txt']);
  const before = projectSiteFacts({ writing: [] }, 'agents');
  assert.ok(before.topic === 'agents');
  assert.deepEqual(before.entries, [], 'an index from before the site listed them');
});

test('site facts: an index that is not an index projects to nothing', () => {
  for (const junk of [null, 'text', 42, [], { writing: 'x', site: [] }]) {
    const list = projectSiteFacts(junk, 'writing');
    assert.ok(list.topic === 'writing');
    assert.deepEqual(list.entries, []);
    const overview = projectSiteFacts(junk, 'overview');
    assert.ok(overview.topic === 'overview');
    assert.deepEqual(overview.sections, []);
  }
});

test('site facts: the client reads the content index on the endpoint origin, with no credential', async () => {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const fetchImpl = (async (url: URL | string, init?: RequestInit) => {
    seen.push({ url: String(url), headers: init?.headers as Record<string, string> });
    return new Response(JSON.stringify(cleanIndex()), { status: 200 });
  }) as typeof fetch;
  const call = await mcpSiteClient(new URL('https://www.mattpyle.com/mcp'), fetchImpl).siteFacts();
  assert.equal(call.ok, true);
  assert.equal(seen[0]!.url, `https://www.mattpyle.com${SITE_FACTS_PATH}`);
  assert.equal(seen[0]!.headers['User-Agent'], USER_AGENT);
  assert.ok(!('Authorization' in seen[0]!.headers));

  const down = (async () => new Response('no', { status: 503 })) as typeof fetch;
  assert.deepEqual(await mcpSiteClient(new URL('https://www.mattpyle.com/mcp'), down).siteFacts(), { ok: false, reason: 'error' });
});

test('replies: one entry per turn, oldest first, bounded by the turn cap', () => {
  let s = newSession({ ...DEFAULT_CAPS, turns: 2 });
  s = withReply({ ...s, turns: 1 }, 'first');
  s = withReply({ ...s, turns: 2 }, 'second');
  s = withReply(s, 'second, again');
  assert.deepEqual(s.replies, [{ turn: 1, text: 'first' }, { turn: 2, text: 'second, again' }]);
  assert.deepEqual(s.lastReply, { turn: 2, text: 'second, again' });
  s = withReply({ ...s, turns: 3 }, 'third');
  assert.deepEqual(s.replies.map((r) => r.turn), [2, 3]);
});
