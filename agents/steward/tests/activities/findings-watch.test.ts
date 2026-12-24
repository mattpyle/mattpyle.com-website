import { test, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationFailure } from '@temporalio/activity';
import { MockActivityEnvironment } from '@temporalio/testing';
import type { Client } from '@temporalio/client';
import { installFakeGitHub, type FakeGitHub } from '../helpers/fake-github.js';
import { DEFECT_FINDING } from '../helpers/finding-fixtures.js';
import { parseFrontmatter } from '../../src/lib/frontmatter.js';
import { ApplicationFailureCategory, DefaultFailureConverter, defaultPayloadConverter, ensureApplicationFailure } from '@temporalio/common';
import proto from '@temporalio/proto';
import { log } from '../../src/lib/logger.js';
import { CheckBroken, type VerifyCheckResult } from '../../src/lib/verify-checks.js';
import {
  WATCH_MIN_GAP_MS,
  WATCH_SPREAD_SECONDS,
  watchFinding as watchFindingActivity,
  watchOffsetSeconds,
  stillPresentMessage,
  watchRetryDelay,
  type WatchFindingDeps,
  type WatchFindingInput,
} from '../../src/activities/findings-watch.js';

const REPO = 'mattpyle/argus';
const SITE = 'temporal-io';
const KEY = 'watch-test--sitewide';
const WORKFLOW_ID = `finding/${SITE}/${KEY}`;
const FINDING = `sites/${SITE}/findings/${KEY}.md`;
const INDEX = `sites/${SITE}/findings/INDEX.md`;
const CONFIG = `sites/${SITE}/config.yaml`;
const WATCHING = ['site:', '  url: https://temporal.io', '  hosts:', '    - docs.temporal.io', '  stop_after: verdict', '  after_verdict: watch', ''].join('\n');
const STOPPING = ['site:', '  url: https://temporal.io', '  stop_after: verdict', ''].join('\n');
const INDEX_TEXT = ['# Findings index', '', `${KEY} | approved | defect | defect-hunt | A label | Approved.`, ''].join('\n');
const NOW = Date.UTC(2026, 10, 25, 8, 0, 0);

const BLOCK = ['verify:', '  - url: https://temporal.io/pricing', '    kind: text', '    expect: {count: 0, of: "Contact sales"}'].join('\n');

function finding(block: string | null = BLOCK, over: (text: string) => string = (t) => t): string {
  const text = DEFECT_FINDING.replace(/^key: .*$/m, `key: ${KEY}`);
  const withBlock = block ? text.replace('references: []\n---', `references: []\n${block}\n---`) : text;
  return over(withBlock);
}

let fake: FakeGitHub | undefined;
afterEach(() => {
  fake?.restore();
  fake = undefined;
});

function seed(files: { config?: string | null; finding?: string | null } = {}): FakeGitHub {
  const seeded: Record<string, string> = { [INDEX]: INDEX_TEXT };
  const config = files.config === undefined ? WATCHING : files.config;
  const file = files.finding === undefined ? finding() : files.finding;
  if (config !== null) seeded[CONFIG] = config;
  if (file !== null) seeded[FINDING] = file;
  fake = installFakeGitHub({ defaultBranch: 'main', seed: seeded });
  return fake;
}

function production(body: string): WatchFindingDeps['runner'] {
  return { fetch: (async () => new Response(body, { status: 200, headers: { 'content-type': 'text/html' } })) as typeof fetch };
}

const INPUT: WatchFindingInput = { repo: REPO, site: SITE, key: KEY, findingPath: FINDING };

function run(deps: WatchFindingDeps = {}, heartbeats: unknown[] = [], client?: Client) {
  const env = new MockActivityEnvironment({ workflowExecution: { workflowId: WORKFLOW_ID, runId: 'run-1' }, ...(client ? { client } : {}) });
  env.on('heartbeat', (details: unknown) => heartbeats.push(details));
  return env.run(() => watchFindingActivity(INPUT, { now: () => NOW, ...deps })) as ReturnType<typeof watchFindingActivity>;
}

async function failure(attempt: Promise<unknown>): Promise<ApplicationFailure> {
  try {
    await attempt;
  } catch (err) {
    assert.ok(err instanceof ApplicationFailure, `expected an ApplicationFailure, got ${String(err)}`);
    return err;
  }
  assert.fail('the attempt did not fail');
}

function runningClient(): { client: Client; described: string[] } {
  const described: string[] = [];
  const client = {
    workflow: {
      getHandle: (workflowId: string) => ({
        describe: async () => {
          described.push(workflowId);
          return { status: { name: 'RUNNING' } };
        },
      }),
    },
  } as unknown as Client;
  return { client, described };
}

const frontmatter = (f: FakeGitHub) => parseFrontmatter(f.file('main', FINDING)!.text).data as Record<string, unknown>;

test('the daily window is 13:20 UTC plus a hashed offset of 0 to 20 minutes, at least an hour away', () => {
  const offset = watchOffsetSeconds(KEY);
  assert.ok(offset >= 0 && offset < WATCH_SPREAD_SECONDS);
  assert.equal(watchOffsetSeconds(KEY), offset, 'the same key gets the same offset every day');
  assert.notEqual(watchOffsetSeconds('another--key'), offset);
  const window = Date.UTC(2026, 10, 25, 13, 20) + offset * 1000;
  assert.equal(NOW + watchRetryDelay(NOW, KEY), window);
  const late = window - WATCH_MIN_GAP_MS + 1;
  assert.equal(late + watchRetryDelay(late, KEY), window + 24 * 60 * 60 * 1000);
  assert.equal(window + 60_000 + watchRetryDelay(window + 60_000, KEY), window + 24 * 60 * 60 * 1000);
  for (let at = NOW; at < NOW + 2 * 86_400_000; at += 7 * 60_000) {
    const delay = watchRetryDelay(at, KEY);
    assert.ok(delay >= WATCH_MIN_GAP_MS && delay <= 25 * 60 * 60 * 1000, `delay ${delay} at ${new Date(at).toISOString()}`);
  }
});

test('every check passes: the file, its Verification and its index line are resolved in one commit that names the run', async () => {
  const f = seed();
  const heartbeats: unknown[] = [];
  const result = await run({ runner: production('<h1>Pricing</h1>') }, heartbeats);
  assert.equal(result.outcome, 'resolved');
  assert.ok(result.outcome === 'resolved' && result.commitSha);
  assert.equal(frontmatter(f).status, 'resolved');
  assert.ok(f.file('main', FINDING)!.text.includes(WORKFLOW_ID), 'the Verification names the run');
  assert.match(f.file('main', INDEX)!.text, new RegExp(`${KEY} \\| resolved`));
  assert.deepEqual(f.history('main'), ['seed', `watch ${KEY}: resolved (${WORKFLOW_ID})`]);
  assert.ok(heartbeats.includes(`watching ${KEY}`), 'the attempt heartbeats under its own name');

  const again = await run({ runner: production('<h1>Pricing</h1>') });
  assert.equal(again.outcome, 'resolved');
  assert.equal(f.history('main').length, 2, 'nothing written twice');
});

test('a check fails: live_on is written by a commit that names the run, and the attempt fails StillPresent, benign, until the window', async (t) => {
  mock.timers.enable({ apis: ['Date'], now: NOW });
  t.after(() => mock.timers.reset());
  const f = seed();
  const err = await failure(run({ runner: production('<a>Contact sales</a>') }));
  assert.equal(err.type, 'StillPresent');
  assert.equal(err.nonRetryable, false);
  assert.equal(err.category, 'BENIGN');
  assert.equal(err.nextRetryDelay, watchRetryDelay(NOW, KEY));
  assert.match(err.message, /^Still present on 2026-11-25: check 1:/);
  assert.match(f.file('main', FINDING)!.text, /^live_on: 2026-11-25$/m);
  assert.match(f.file('main', FINDING)!.text, /^live_by: check$/m);
  assert.equal(frontmatter(f).status, 'approved');
  assert.deepEqual(f.history('main'), ['seed', `watch ${KEY}: live on 2026-11-25 (${WORKFLOW_ID})`]);
});

test('no checks fails NoChecks, benign, until the window, and writes nothing', async () => {
  const f = seed({ finding: finding(null) });
  const err = await failure(run());
  assert.equal(err.type, 'NoChecks');
  assert.equal(err.category, 'BENIGN');
  assert.equal(err.nextRetryDelay, watchRetryDelay(NOW, KEY));
  assert.deepEqual(f.history('main'), ['seed', ]);
});

test('a refused block, a broken check or a broken config fails ChecksUnreadable, not benign, until the window', async () => {
  seed({ finding: finding(BLOCK.replace('https://temporal.io/pricing', 'https://example.com/pricing')) });
  const refused = await failure(run());
  assert.equal(refused.type, 'ChecksUnreadable');
  assert.equal(refused.category, undefined);
  assert.equal(refused.nonRetryable, false);
  assert.equal(refused.nextRetryDelay, watchRetryDelay(NOW, KEY));
  assert.match(refused.message, /^The verify block was refused:/);

  fake?.restore();
  seed({ finding: finding(['verify:', '  - url: https://temporal.io/pricing', '    kind: js', '    expect: {js: "document.title", equals: "x"}'].join('\n')) });
  const broken = await failure(
    run({
      runner: {
        openProbe: async () => {
          throw new CheckBroken('the expression does not run');
        },
      },
    }),
  );
  assert.equal(broken.type, 'ChecksUnreadable', broken.message);
  assert.equal(broken.nonRetryable, false, 'nothing permanent leaves the attempt');

  fake?.restore();
  seed({ config: 'site:\n  stop_after: verdict\n  after_verdict: watch\n' });
  const config = await failure(run());
  assert.equal(config.type, 'ChecksUnreadable');
  assert.match(config.message, /^The site config does not read:/);
});

test('a site that no longer watches answers stopped, and so does a site with no config', async () => {
  seed({ config: STOPPING });
  assert.deepEqual(await run(), { outcome: 'stopped' });
  fake?.restore();
  seed({ config: null });
  assert.deepEqual(await run(), { outcome: 'stopped' });
});

test('a file decided elsewhere answers decided with its status, a missing file included', async () => {
  seed({ finding: finding(BLOCK, (t) => t.replace('status: approved', 'status: reopened')) });
  assert.deepEqual(await run(), { outcome: 'decided', status: 'reopened' });
  fake?.restore();
  seed({ finding: finding(BLOCK, (t) => t.replace('status: approved', 'status: resolved')) });
  assert.deepEqual(await run(), { outcome: 'decided', status: 'resolved' }, 'resolved by someone else: its file does not name this run');
  fake?.restore();
  seed({ finding: finding(BLOCK, (t) => t.replace('resolved_run:', 'resolved_run: 2026-11-20T0100Z')) });
  assert.deepEqual(await run(), { outcome: 'decided', status: 'approved' });
  fake?.restore();
  seed({ finding: null });
  assert.deepEqual(await run(), { outcome: 'decided', status: null });
});

test('production not answering is thrown as it is, so the policy retries it in 15 minutes', async () => {
  seed();
  let thrown: unknown;
  try {
    await run({ runner: { fetch: (async () => new Response('down', { status: 503 })) as typeof fetch } });
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown, 'the attempt failed');
  const delay = thrown instanceof ApplicationFailure ? thrown.nextRetryDelay : undefined;
  assert.equal(delay ?? undefined, undefined, 'no delay to the window');
  assert.ok(!(thrown instanceof ApplicationFailure && thrown.nonRetryable));
});

test('a site that disallows steward-audit costs one robots.txt request, writes nothing and waits for the next window', async (t) => {
  t.mock.method(log, 'warn', () => {});
  const f = seed();
  const asked: string[] = [];
  const fetcher = (async (url: string | URL) => {
    asked.push(String(url));
    return new Response('User-agent: steward-audit\nDisallow: /\n', { status: 200 });
  }) as typeof fetch;
  const err = await failure(run({ runner: { fetch: fetcher } }));
  assert.equal(err.type, 'ChecksDisallowed');
  assert.equal(err.nonRetryable, false, 'the watch goes on');
  assert.equal(err.nextRetryDelay, watchRetryDelay(NOW, KEY));
  assert.match(err.message, /^not checked, and no page was requested: check 1: https:\/\/temporal\.io\/robots\.txt disallows /);
  assert.deepEqual(asked, ['https://temporal.io/robots.txt']);
  assert.deepEqual(f.history('main'), ['seed'], 'a refusal is never written as a measurement');
});

test('a branch that moves under the commit is retried inside the attempt', async () => {
  const f = seed();
  const fakeFetch = globalThis.fetch;
  let moved = false;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!moved && (init?.method ?? 'GET').toUpperCase() === 'PATCH' && url.includes('/git/refs/heads/main')) {
      moved = true;
      f.push('main', 'sites/temporal-io/findings/other.md', 'another writer\n', 'argus: another finding');
    }
    return fakeFetch(input, init);
  }) as typeof fetch;
  try {
    const result = await run({ runner: production('<h1>Pricing</h1>') });
    assert.equal(result.outcome, 'resolved');
  } finally {
    globalThis.fetch = fakeFetch;
  }
  assert.ok(moved);
  assert.deepEqual(f.history('main'), ['seed', 'argus: another finding', `watch ${KEY}: resolved (${WORKFLOW_ID})`]);
});

test("the run's own write commits while its execution is open, and asks Temporal for no run", async () => {
  const f = seed();
  const { client, described } = runningClient();
  const result = await run({ runner: production('<h1>Pricing</h1>') }, [], client);
  assert.equal(result.outcome, 'resolved');
  assert.equal(frontmatter(f).status, 'resolved');
  assert.deepEqual(f.history('main'), ['seed', `watch ${KEY}: resolved (${WORKFLOW_ID})`]);
  assert.deepEqual(described, []);
});

const encodedSize = (err: unknown): number =>
  proto.temporal.api.failure.v1.Failure.encode(new DefaultFailureConverter().errorToFailure(ensureApplicationFailure(err), defaultPayloadConverter)).finish()
    .length;
const FAILURE_BUDGET = 2_048;
const longUrl = (i: number) => `https://temporal.io/${String(i).padStart(4, '0')}/${'p'.repeat(1_990)}`;
const failingMarkdown = (): WatchFindingDeps['runner'] => ({
  fetch: (async () => new Response('# Page', { status: 200, headers: { 'content-type': `text/html; ${'q'.repeat(6_000)}` } })) as typeof fetch,
});
const jsBlock = ['verify:', '  - url: https://temporal.io/pricing', '    kind: js', '    expect: {expression: "document.title", equals: "x"}'].join('\n');
const throwingProbe = (err: unknown): WatchFindingDeps['runner'] => ({
  fetch: (async () => new Response('', { status: 404 })) as typeof fetch,
  openProbe: async () => {
    throw err;
  },
});

async function thrownBy(attempt: Promise<unknown>): Promise<unknown> {
  try {
    await attempt;
  } catch (err) {
    return err;
  }
  assert.fail('the attempt did not fail');
}

function runAs(input: WatchFindingInput, deps: WatchFindingDeps = {}) {
  const env = new MockActivityEnvironment({ workflowExecution: { workflowId: `finding/${SITE}/${input.key}`, runId: 'run-1' } });
  return env.run(() => watchFindingActivity(input, { now: () => NOW, ...deps })) as ReturnType<typeof watchFindingActivity>;
}

class ProbeDown extends Error {}

test('every path a failure leaves the attempt by encodes under 2,048 bytes at its worst', async (t) => {
  const warned = t.mock.method(log, 'warn', () => {});
  const huge = 'h'.repeat(100_000);
  const cases: { path: string; type: string; arrange: () => Promise<unknown> }[] = [
    {
      path: 'a: the site config does not read',
      type: 'ChecksUnreadable',
      arrange: () => {
        const hosts = Array.from({ length: 400 }, (_, i) => `    - "NOT A HOST ${i} ${'z'.repeat(200)}"`);
        seed({ config: ['site:', '  url: https://temporal.io', '  hosts:', ...hosts, '  after_verdict: watch', ''].join('\n') });
        return thrownBy(run());
      },
    },
    {
      path: 'b: no checks, under the longest key a workflow ID allows',
      type: 'NoChecks',
      arrange: () => {
        const key = `k${'e'.repeat(960)}`;
        const path = `sites/${SITE}/findings/${key}.md`;
        fake = installFakeGitHub({ defaultBranch: 'main', seed: { [INDEX]: INDEX_TEXT, [CONFIG]: WATCHING, [path]: finding(null) } });
        return thrownBy(runAs({ ...INPUT, key, findingPath: path }));
      },
    },
    {
      path: 'c: the verify block is refused',
      type: 'ChecksUnreadable',
      arrange: () => {
        const checks = Array.from({ length: 200 }, () => [`  - url: https://temporal.io/x`, `    kind: "${'k'.repeat(1_900)}"`, '    expect: 200']);
        seed({ finding: finding(['verify:', ...checks.flat()].join('\n')) });
        return thrownBy(run());
      },
    },
    {
      path: 'd: a check does not run',
      type: 'ChecksUnreadable',
      arrange: () => {
        seed({ finding: finding(jsBlock) });
        return thrownBy(run({ runner: throwingProbe(new CheckBroken(huge)) }));
      },
    },
    {
      path: 'e: still present on 12 checks of 20 long URLs',
      type: 'StillPresent',
      arrange: () => {
        const checks = Array.from({ length: 12 }, (_, c) => [
          '  - url:',
          ...Array.from({ length: 20 }, (_, u) => `      - ${longUrl(c * 20 + u)}`),
          '    kind: markdown',
          '    expect: {contains: "Pricing"}',
        ]);
        seed({ finding: finding(['verify:', ...checks.flat()].join('\n')) });
        return thrownBy(run({ runner: failingMarkdown() }));
      },
    },
    {
      path: 'f: a permanent failure is made retryable',
      type: 'ProbeRefused',
      arrange: () => {
        seed({ finding: finding(jsBlock) });
        return thrownBy(run({ runner: throwingProbe(ApplicationFailure.nonRetryable(huge, 'ProbeRefused')) }));
      },
    },
    {
      path: 'g: a retryable failure with details and a cause',
      type: 'RateLimited',
      arrange: () => {
        seed({ finding: finding(jsBlock) });
        const err = ApplicationFailure.create({ type: 'RateLimited', message: huge, nextRetryDelay: 60_000, details: [huge], cause: new Error(huge) });
        return thrownBy(run({ runner: throwingProbe(err) }));
      },
    },
    {
      path: 'g: a plain error with a cause',
      type: 'ProbeDown',
      arrange: () => {
        seed({ finding: finding(jsBlock) });
        return thrownBy(run({ runner: throwingProbe(new ProbeDown(huge, { cause: new Error(huge) })) }));
      },
    },
  ];
  for (const { path, type, arrange } of cases) {
    fake?.restore();
    fake = undefined;
    const err = await arrange();
    assert.ok(err instanceof ApplicationFailure, path);
    assert.equal(err.type, type, `${path}: ${err.message.slice(0, 200)}`);
    const size = encodedSize(err);
    assert.ok(size < FAILURE_BUDGET, `${path}: ${size} bytes`);
  }
  assert.ok(warned.mock.callCount() >= 6, 'every failure that is not benign is logged');
});

test('bounding keeps the retry: the delay, the category and a plain error name as its type', async (t) => {
  t.mock.method(log, 'warn', () => {});
  const huge = 'h'.repeat(10_000);

  seed({ finding: finding(jsBlock) });
  const plain = await thrownBy(run({ runner: throwingProbe(new ProbeDown(huge)) }));
  assert.ok(plain instanceof ApplicationFailure);
  assert.equal(plain.type, 'ProbeDown');
  assert.equal(plain.nextRetryDelay, undefined);
  assert.equal(plain.category, undefined);
  assert.equal(plain.nonRetryable, false);

  fake?.restore();
  seed({ finding: finding(jsBlock) });
  const bare = await thrownBy(run({ runner: throwingProbe(new Error(huge)) }));
  assert.ok(bare instanceof ApplicationFailure);
  assert.equal(bare.type, 'Error');

  fake?.restore();
  seed({ finding: finding(jsBlock) });
  const limited = await thrownBy(
    run({ runner: throwingProbe(ApplicationFailure.create({ type: 'RateLimited', message: huge, nextRetryDelay: 60_000 })) }),
  );
  assert.ok(limited instanceof ApplicationFailure);
  assert.equal(limited.type, 'RateLimited');
  assert.equal(limited.nextRetryDelay, 60_000);
  assert.equal(limited.category, undefined);

  fake?.restore();
  seed();
  const present = await thrownBy(run({ runner: production('<a>Contact sales</a>') }));
  assert.ok(present instanceof ApplicationFailure);
  assert.equal(present.category, ApplicationFailureCategory.BENIGN);
  assert.equal(present.nextRetryDelay, watchRetryDelay(NOW, KEY));
});

test('a failure that is not benign is logged in full, its cause chain included, before it is bounded', async (t) => {
  const warned = t.mock.method(log, 'warn', () => {});
  const huge = 'h'.repeat(10_000);
  seed({ finding: finding(jsBlock) });
  await thrownBy(run({ runner: throwingProbe(new ProbeDown(huge, { cause: new TypeError(`${huge}!`) })) }));
  const [fields] = warned.mock.calls.at(-1)!.arguments as unknown as [{ type: string; chain: { type: string; message: string }[] }];
  assert.equal(fields.type, 'ProbeDown');
  assert.deepEqual(fields.chain, [
    { type: 'ProbeDown', message: huge },
    { type: 'TypeError', message: `${huge}!` },
  ]);

  warned.mock.resetCalls();
  fake?.restore();
  seed();
  await thrownBy(run({ runner: production('<a>Contact sales</a>') }));
  assert.equal(warned.mock.callCount(), 0, 'StillPresent is benign');
});

test('a bounded StillPresent names the day, every failing check with its pass count, and the first failing URL whole', () => {
  const rows: VerifyCheckResult[] = Array.from({ length: 12 }, (_, c) => {
    const urls = Array.from({ length: 20 }, (_, u) => `https://temporal.io/${c}/${u}/${'p'.repeat(200)}`);
    return {
      n: c + 1,
      url: urls,
      kind: 'text',
      pass: false,
      expected: 'contains "x"',
      measured: `${c} of 20 pass; failed: ${urls.slice(c).map((url) => `${url} (0 occurrences)`).join(', ')}`,
    };
  });
  const message = stillPresentMessage('2026-12-08', rows);
  assert.ok(Buffer.byteLength(message) <= 1_200, `${Buffer.byteLength(message)} bytes`);
  assert.match(message, /^Still present on 2026-12-08: check 1: 0 of 20 pass; failed: https:\/\/temporal\.io\/0\/0\/p{200} \(0 occurrences\)/);
  for (const row of rows) assert.ok(message.includes(`check ${row.n}: ${row.n - 1} of 20 pass`), `check ${row.n}`);

  const short: VerifyCheckResult[] = [
    { n: 1, url: 'https://temporal.io/a', kind: 'status', pass: false, expected: 'status 200', measured: 'status 404' },
    { n: 2, url: 'https://temporal.io/b', kind: 'status', pass: true, expected: 'status 200', measured: 'status 200' },
  ];
  assert.equal(stillPresentMessage('2026-12-08', short), 'Still present on 2026-12-08: check 1: status 404');
});

test('a first failing URL longer than the budget is clipped with an ellipsis', () => {
  const url = `https://temporal.io/${'p'.repeat(5_000)}`;
  const message = stillPresentMessage('2026-12-08', [
    { n: 1, url: [url], kind: 'status', pass: false, expected: 'status 200', measured: `0 of 1 pass; failed: ${url} (status 404)` },
  ]);
  assert.ok(Buffer.byteLength(message) <= 1_200);
  assert.ok(message.endsWith('…'));
  assert.match(message, /^Still present on 2026-12-08: check 1: 0 of 1 pass; failed: https:\/\/temporal\.io\/p+…$/);
});
