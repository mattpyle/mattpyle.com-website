import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationFailure } from '@temporalio/activity';
import { awaitPreviewDeploy } from '../../src/activities/findings.js';
import { MockActivityEnvironment } from '@temporalio/testing';
import { runFindingChecks as runFindingChecksActivity } from '../../src/activities/verify-finding.js';
import { VERCEL_BYPASS_ENV, VERCEL_BYPASS_HEADER } from '../../src/lib/vercel-bypass.mjs';
import { bypassFetch, onOrigin, type VerifyCheck } from '../../src/lib/verify-checks.js';
import { DEFECT_KEY, ORIGIN } from '../helpers/finding-fixtures.js';
import { SIGNING_KEY_ENV, generateSigningKey } from '../../src/lib/agent-audit/request-signing.js';
import { AUDIT_USER_AGENT } from '../../src/lib/agent-audit/safe-fetch.js';
import { installFakeAppCredentials, type FakeAppCredentials } from '../helpers/fake-github-app.js';

const runFindingChecks = (...args: Parameters<typeof runFindingChecksActivity>) =>
  new MockActivityEnvironment().run(() => runFindingChecksActivity(...args)) as ReturnType<typeof runFindingChecksActivity>;

const PREVIEW = 'https://mattpyle-com-website-abc123-mattpyles-projects.vercel.app';
const SECRET = 'test-bypass-secret';
const SITE_REPO = 'mattpyle/mattpyle.com-website';

const realFetch = globalThis.fetch;
let appAuth: FakeAppCredentials | undefined;
const previousSecret = process.env[VERCEL_BYPASS_ENV];

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

afterEach(() => {
  globalThis.fetch = realFetch;
  appAuth?.restore();
  appAuth = undefined;
  restore(VERCEL_BYPASS_ENV, previousSecret);
});

async function rejectsWith(promise: Promise<unknown>, type: string, nonRetryable: boolean): Promise<ApplicationFailure> {
  let caught: unknown;
  await promise.catch((err) => {
    caught = err;
  });
  assert.ok(caught instanceof ApplicationFailure, `expected an ApplicationFailure, got ${String(caught)}`);
  assert.equal(caught.type, type);
  assert.equal(caught.nonRetryable, nonRetryable);
  return caught;
}

const CHECK: VerifyCheck = { url: `${ORIGIN}/scorecard/?view=runs`, kind: 'text', expect: { count: 0, of: '100/100 (Fail)' } };

test("a block on the preview keeps each check's path, query and expectation", () => {
  assert.deepEqual(onOrigin([CHECK, { url: `${ORIGIN}/`, kind: 'status', expect: 200 }], PREVIEW), [
    { url: `${PREVIEW}/scorecard/?view=runs`, kind: 'text', expect: { count: 0, of: '100/100 (Fail)' } },
    { url: `${PREVIEW}/`, kind: 'status', expect: 200 },
  ]);
  const list: VerifyCheck = { url: [`${ORIGIN}/writing/a/`, `${ORIGIN}/writing/b/?x=1`], kind: 'header', expect: { name: 'link', absent: true } };
  assert.deepEqual(onOrigin([list], PREVIEW), [{ ...list, url: [`${PREVIEW}/writing/a/`, `${PREVIEW}/writing/b/?x=1`] }]);
});

test('the bypass secret goes to the preview origin and nowhere a redirect leads', async () => {
  const seen: [string, string | null][] = [];
  const base = (async (url: string | URL, init: RequestInit = {}) => {
    const u = String(url);
    seen.push([u, new Headers(init.headers).get(VERCEL_BYPASS_HEADER)]);
    assert.equal(init.redirect, 'manual', 'every hop is followed by hand');
    if (u === `${PREVIEW}/old`) return new Response(null, { status: 308, headers: { location: '/new' } });
    if (u === `${PREVIEW}/new`) return new Response(null, { status: 302, headers: { location: `${ORIGIN}/new` } });
    return new Response('ok', { status: 200 });
  }) as typeof fetch;
  const fetcher = bypassFetch(PREVIEW, SECRET, base);

  const res = await fetcher(`${PREVIEW}/old`, { headers: { 'User-Agent': 'steward-audit' } });
  assert.equal(res.status, 200);
  assert.deepEqual(seen, [
    [`${PREVIEW}/old`, SECRET],
    [`${PREVIEW}/new`, SECRET],
    [`${ORIGIN}/new`, null],
  ]);

  seen.length = 0;
  const manual = await fetcher(`${PREVIEW}/old`, { redirect: 'manual' });
  assert.equal(manual.status, 308);
  assert.equal(seen.length, 1);
});

test('the check run on a preview swaps the origin and carries the secret, and its result does not', async () => {
  process.env[VERCEL_BYPASS_ENV] = SECRET;
  const seen: [string, string | null][] = [];
  const fetcher = (async (url: string | URL, init: RequestInit = {}) => {
    seen.push([String(url), new Headers(init.headers).get(VERCEL_BYPASS_HEADER)]);
    return new Response('<p>Accessibility: 1 axe violation (Fail)</p>', { status: 200 });
  }) as typeof fetch;
  const run = await runFindingChecks({ key: DEFECT_KEY, checks: [CHECK], previewOrigin: PREVIEW }, { fetch: fetcher });

  assert.deepEqual(seen, [
    [`${PREVIEW}/robots.txt`, SECRET],
    [`${PREVIEW}/scorecard/?view=runs`, SECRET],
  ]);
  assert.equal(run.passed, true);
  assert.ok(!JSON.stringify(run).includes(SECRET), 'the secret is in no result');
});

test('a null preview origin is refused before any request, so production is not measured in its place', async () => {
  let requests = 0;
  const fetcher = (async () => {
    requests++;
    return new Response('');
  }) as typeof fetch;
  await rejectsWith(runFindingChecks({ key: DEFECT_KEY, checks: [CHECK], previewOrigin: null }, { fetch: fetcher }), 'PreviewNotBuilt', true);
  assert.equal(requests, 0);
});

test('a worker without the bypass secret refuses the preview run before any request', async () => {
  process.env[VERCEL_BYPASS_ENV] = '';
  let requests = 0;
  const fetcher = (async () => {
    requests++;
    return new Response('');
  }) as typeof fetch;
  const err = await rejectsWith(
    runFindingChecks({ key: DEFECT_KEY, checks: [CHECK], previewOrigin: PREVIEW }, { fetch: fetcher }),
    'PreviewBypassMissing',
    true,
  );
  assert.match(err.message, /VERCEL_AUTOMATION_BYPASS_SECRET is not set/);
  assert.equal(requests, 0);
});

test('the production run sends no secret, even when the worker has one', async () => {
  process.env[VERCEL_BYPASS_ENV] = SECRET;
  let header: string | null = 'unset';
  const fetcher = (async (_url: string | URL, init: RequestInit = {}) => {
    header = new Headers(init.headers).get(VERCEL_BYPASS_HEADER);
    return new Response('<p>100/100 (Fail)</p>', { status: 200 });
  }) as typeof fetch;
  const run = await runFindingChecks({ key: DEFECT_KEY, checks: [CHECK] }, { fetch: fetcher });
  assert.equal(header, null);
  assert.equal(run.passed, false);
});

test('the check run signs each request, a preview hop included, beside the bypass secret, when the worker holds the key', async (t) => {
  process.env[VERCEL_BYPASS_ENV] = SECRET;
  process.env[SIGNING_KEY_ENV] = JSON.stringify(generateSigningKey().privateJwk);
  t.after(() => delete process.env[SIGNING_KEY_ENV]);
  const seen: Array<{ url: string; ua: string | null; bypass: string | null; signature: string | null }> = [];
  const fetcher = (async (url: string | URL, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    seen.push({ url: String(url), ua: headers.get('user-agent'), bypass: headers.get(VERCEL_BYPASS_HEADER), signature: headers.get('signature') });
    if (String(url) === `${PREVIEW}/scorecard/?view=runs`) return new Response(null, { status: 308, headers: { location: '/scorecard/runs/' } });
    return new Response('<p>Accessibility: 1 axe violation (Fail)</p>', { status: 200 });
  }) as typeof fetch;

  const preview = await runFindingChecks({ key: DEFECT_KEY, checks: [CHECK], previewOrigin: PREVIEW }, { fetch: fetcher });
  assert.equal(preview.passed, true);
  assert.deepEqual(seen.map(({ url, ua, bypass }) => [url, ua, bypass]), [
    [`${PREVIEW}/robots.txt`, AUDIT_USER_AGENT, SECRET],
    [`${PREVIEW}/scorecard/?view=runs`, AUDIT_USER_AGENT, SECRET],
    [`${PREVIEW}/scorecard/runs/`, AUDIT_USER_AGENT, SECRET],
  ]);
  assert.ok(seen.every(({ signature }) => signature?.startsWith('sig1=:')));
  assert.equal(new Set(seen.map(({ signature }) => signature)).size, 3, 'each hop carries its own signature');

  seen.length = 0;
  await runFindingChecks({ key: DEFECT_KEY, checks: [CHECK] }, { fetch: fetcher });
  assert.equal(seen.length, 2);
  assert.ok(seen.every(({ bypass }) => bypass === null));
  assert.ok(seen.every(({ signature }) => signature?.startsWith('sig1=:')));
});

const DEPLOYS = `/repos/${SITE_REPO}/deployments?sha=c-head&environment=Preview&per_page=1`;
const status = (id: number) => `/repos/${SITE_REPO}/deployments/${id}/statuses?per_page=1`;

function scriptGitHub(routes: Record<string, unknown>): string[] {
  const calls: string[] = [];
  appAuth?.restore();
  appAuth = installFakeAppCredentials();
  globalThis.fetch = appAuth.wrap((async (url: string | URL) => {
    const u = new URL(String(url));
    const path = `${u.pathname}${u.search}`;
    calls.push(path);
    if (!(path in routes)) throw new Error(`no scripted route for ${path}`);
    return new Response(JSON.stringify(routes[path]), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch);
  return calls;
}

const previewInput = { repo: SITE_REPO, sha: 'c-head', environment: 'Preview' };

test("a ready preview is the origin of its status's environment URL", async () => {
  scriptGitHub({
    [DEPLOYS]: [{ id: 41 }],
    [status(41)]: [{ state: 'success', environment_url: `${PREVIEW}/` }],
  });
  assert.deepEqual(await awaitPreviewDeploy(previewInput), { origin: PREVIEW, deploymentId: 41 });
});

test('no deployment yet, or one still building, is the retryable PreviewNotReady', async () => {
  scriptGitHub({ [DEPLOYS]: [] });
  await rejectsWith(awaitPreviewDeploy(previewInput), 'PreviewNotReady', false);
  scriptGitHub({ [DEPLOYS]: [{ id: 41 }], [status(41)]: [{ state: 'in_progress' }] });
  await rejectsWith(awaitPreviewDeploy(previewInput), 'PreviewNotReady', false);
});

test('a failed preview build is PreviewFailed, which no retry mends', async () => {
  scriptGitHub({ [DEPLOYS]: [{ id: 41 }], [status(41)]: [{ state: 'failure' }] });
  const err = await rejectsWith(awaitPreviewDeploy(previewInput), 'PreviewFailed', true);
  assert.match(err.message, /c-head ended failure/);
});

const RSS = `${ORIGIN}/rss.xml`;
const RSS_CHECK: VerifyCheck = { url: `${ORIGIN}/llms.txt`, kind: 'text', expect: { contains: RSS } };

async function previewBody(body: string, check: VerifyCheck = RSS_CHECK, previewOrigin: string | null = PREVIEW) {
  process.env[VERCEL_BYPASS_ENV] = SECRET;
  const fetcher = (async () => new Response(body, { status: 200 })) as typeof fetch;
  return runFindingChecks({ key: DEFECT_KEY, checks: [check], ...(previewOrigin ? { previewOrigin } : {}) }, { fetch: fetcher });
}

test('a needle that names production passes on a body that carries the preview origin (MP-136)', async () => {
  const run = await previewBody(`- [RSS](${PREVIEW}/rss.xml)`);
  assert.equal(run.passed, true);
  assert.equal(run.results[0].expected, `contains ${JSON.stringify(RSS)}`, 'the expectation stays as the finding wrote it');
});

test('a needle that names production still passes on a preview that serves the production origin', async () => {
  assert.equal((await previewBody(`- [RSS](${RSS})`)).passed, true);
});

test('a body that carries neither origin still fails', async () => {
  const run = await previewBody('- [RSS](https://example.org/rss.xml)');
  assert.equal(run.passed, false);
  assert.equal(run.results[0].measured, '0 occurrences');
});

test("a count of a needle counts the preview's form and the production form together", async () => {
  const count: VerifyCheck = { url: `${ORIGIN}/llms.txt`, kind: 'text', expect: { count: 2, of: RSS } };
  assert.equal((await previewBody(`${PREVIEW}/rss.xml and ${RSS}`, count)).passed, true);
});

test('another origin is left as written, and a host that only starts with the preview origin is not read as production', async () => {
  const foreign: VerifyCheck = { url: `${ORIGIN}/llms.txt`, kind: 'text', expect: { contains: 'https://example.org/rss.xml' } };
  assert.equal((await previewBody('https://example.org/rss.xml', foreign)).passed, true);
  assert.equal((await previewBody(`${PREVIEW}/rss.xml`, foreign)).passed, false);
  const lookalike = (await previewBody(`${PREVIEW}.evil.example/rss.xml and ${PREVIEW}-x/rss.xml`)).results[0];
  assert.equal(lookalike.pass, false);
});

test('with no preview origin nothing is read differently', async () => {
  assert.equal((await previewBody(`- [RSS](${PREVIEW}/rss.xml)`, RSS_CHECK, null)).passed, false);
  assert.equal((await previewBody(`- [RSS](${RSS})`, RSS_CHECK, null)).passed, true);
});

test('a header value, and a selector or js result, are read the same way', async () => {
  const header: VerifyCheck = { url: `${ORIGIN}/`, kind: 'header', expect: { name: 'link', contains: RSS } };
  process.env[VERCEL_BYPASS_ENV] = SECRET;
  const fetcher = (async () => new Response('', { status: 200, headers: { link: `<${PREVIEW}/rss.xml>; rel="alternate"` } })) as typeof fetch;
  assert.equal((await runFindingChecks({ key: DEFECT_KEY, checks: [header], previewOrigin: PREVIEW }, { fetch: fetcher })).passed, true);

  const probe = { evaluate: async () => `${PREVIEW}/rss.xml`, close: async () => {} };
  const js: VerifyCheck = { url: `${ORIGIN}/`, kind: 'js', expect: { expression: 'x', equals: RSS } };
  const attribute: VerifyCheck = { url: `${ORIGIN}/`, kind: 'selector', expect: { selector: 'link', attribute: 'href', equals: RSS } };
  const run = await runFindingChecks(
    { key: DEFECT_KEY, checks: [js, attribute], previewOrigin: PREVIEW },
    { fetch: fetcher, openProbe: async () => probe },
  );
  assert.deepEqual(run.results.map((row) => row.pass), [true, true]);
});
