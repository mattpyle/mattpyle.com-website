import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationFailure } from '@temporalio/activity';
import type { Client } from '@temporalio/client';
import { MockActivityEnvironment } from '@temporalio/testing';
import { installFakeGitHub, type FakeGitHub } from '../helpers/fake-github.js';
import { installFakeAppCredentials, type FakeAppCredentials } from '../helpers/fake-github-app.js';
import {
  awaitFixPrMerge,
  closeConflictingFixPr,
  prConflicts,
  recutComment,
  requestFixSlot,
} from '../../src/activities/findings.js';
import { DEFECT_FINDING, OPPORTUNITY_FINDING, OPPORTUNITY_KEY } from '../helpers/finding-fixtures.js';
import { causePaths } from '../../src/lib/fix-dispatch.js';
import { parseFindingBody } from '../../src/lib/findings.js';

const SITE_REPO = 'mattpyle/mattpyle.com-website';
const PR = `https://github.com/${SITE_REPO}/pull/402`;
const SIBLING = `https://github.com/${SITE_REPO}/pull/401`;
const OLDER = `https://github.com/${SITE_REPO}/pull/399`;

const realFetch = globalThis.fetch;
let fake: FakeGitHub | undefined;
let appAuth: FakeAppCredentials | undefined;

afterEach(() => {
  globalThis.fetch = realFetch;
  appAuth?.restore();
  appAuth = undefined;
  fake?.restore();
  fake = undefined;
});

interface Call {
  method: string;
  path: string;
  body: any;
}

function scriptGitHub(routes: Record<string, unknown | ((body: any) => unknown)>): Call[] {
  const calls: Call[] = [];
  appAuth?.restore();
  appAuth = installFakeAppCredentials();
  globalThis.fetch = appAuth.wrap((async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? 'GET';
    const path = `${u.pathname}${u.search}`;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    const key = `${method} ${path}`;
    if (!(key in routes)) throw new Error(`no scripted route for ${key}`);
    const answer = routes[key];
    const json = typeof answer === 'function' ? (answer as (b: any) => unknown)(body) : answer;
    return new Response(JSON.stringify(json), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch);
  return calls;
}

test('a conflict is mergeable false with state dirty; null is GitHub still computing', () => {
  assert.equal(prConflicts({ mergeable: false, mergeable_state: 'dirty' }), true);
  assert.equal(prConflicts({ mergeable: null, mergeable_state: 'unknown' }), false);
  assert.equal(prConflicts({ mergeable: false, mergeable_state: 'blocked' }), false);
  assert.equal(prConflicts({ mergeable: true, mergeable_state: 'clean' }), false);
});

test('a dispatched merge wait ends conflicting on a dirty PR; an undispatched one keeps polling', async () => {
  scriptGitHub({ [`GET /repos/${SITE_REPO}/pulls/402`]: { state: 'open', merged: false, mergeable: false, mergeable_state: 'dirty' } });
  assert.deepEqual(await awaitFixPrMerge(PR, { reportConflict: true }), { prUrl: PR, state: 'conflicting', mergeSha: null, at: null });

  let caught: unknown;
  await awaitFixPrMerge(PR).catch((err) => {
    caught = err;
  });
  assert.ok(caught instanceof ApplicationFailure);
  assert.equal(caught.type, 'PrStillOpen');
  assert.equal(caught.nonRetryable, false);
});

test('a dispatched merge wait still polls while GitHub computes mergeability', async () => {
  scriptGitHub({ [`GET /repos/${SITE_REPO}/pulls/402`]: { state: 'open', merged: false, mergeable: null, mergeable_state: 'unknown' } });
  await assert.rejects(awaitFixPrMerge(PR, { reportConflict: true }), (err: unknown) => (err as ApplicationFailure).type === 'PrStillOpen');
});

function conflictRoutes(state: { closed: boolean }, existingComments: { body: string }[] = []) {
  return {
    [`GET /repos/${SITE_REPO}/pulls/402`]: () => ({
      state: state.closed ? 'closed' : 'open',
      created_at: '2026-10-30T06:02:00Z',
      base: { ref: 'master' },
    }),
    [`GET /repos/${SITE_REPO}/pulls/402/files?per_page=100`]: [{ filename: 'public/.well-known/mcp-server' }, { filename: 'src/pages/mcp.ts' }],
    [`GET /repos/${SITE_REPO}/pulls?state=closed&base=master&sort=updated&direction=desc&per_page=30`]: [
      { number: 403, html_url: `https://github.com/${SITE_REPO}/pull/403`, merged_at: null },
      { number: 401, html_url: SIBLING, merged_at: '2026-10-30T07:00:00Z' },
      { number: 400, html_url: `https://github.com/${SITE_REPO}/pull/400`, merged_at: '2026-10-30T06:30:00Z' },
      { number: 399, html_url: OLDER, merged_at: '2026-10-30T05:00:00Z' },
    ],
    [`GET /repos/${SITE_REPO}/pulls/401/files?per_page=100`]: [{ filename: 'public/.well-known/mcp-server' }],
    [`GET /repos/${SITE_REPO}/pulls/400/files?per_page=100`]: [{ filename: 'src/content/writing/other.md' }],
    [`GET /repos/${SITE_REPO}/issues/402/comments?per_page=100`]: existingComments,
    [`POST /repos/${SITE_REPO}/issues/402/comments`]: { id: 1 },
    [`PATCH /repos/${SITE_REPO}/pulls/402`]: () => {
      state.closed = true;
      return { state: 'closed' };
    },
  };
}

test('a conflicting PR is closed with a comment naming the sibling merged since it opened, on the shared file', async () => {
  const state = { closed: false };
  const calls = scriptGitHub(conflictRoutes(state));
  const result = await closeConflictingFixPr(PR);
  assert.deepEqual(result, { closed: true, siblings: [SIBLING], files: ['public/.well-known/mcp-server'] });
  assert.equal(state.closed, true);
  assert.ok(!calls.some((c) => c.path.includes('/pulls/399/')), 'a PR merged before this one opened is no candidate');
  assert.ok(!calls.some((c) => c.path.includes('/pulls/403/')), 'an unmerged closed PR is no candidate');
  const comment = calls.find((c) => c.method === 'POST')?.body.body as string;
  assert.match(comment, /^<!-- steward:recut -->\n/);
  assert.match(comment, /It conflicts with `master` since https:\/\/github\.com\/.+\/pull\/401 merged, on `public\/\.well-known\/mcp-server`\./);
  assert.match(comment, /cut from the new `master`\.$/);
  assert.deepEqual(calls.find((c) => c.method === 'PATCH')?.body, { state: 'closed' });
});

test('a retry after the comment landed does not post it twice', async () => {
  const state = { closed: false };
  const calls = scriptGitHub(conflictRoutes(state, [{ body: recutComment([SIBLING], []) }]));
  await closeConflictingFixPr(PR);
  assert.equal(calls.filter((c) => c.method === 'POST').length, 0);
  assert.equal(calls.filter((c) => c.method === 'PATCH').length, 1);
});

test('a PR no longer open is left alone, and the result says so', async () => {
  const calls = scriptGitHub(conflictRoutes({ closed: true }));
  assert.deepEqual(await closeConflictingFixPr(PR), { closed: false, siblings: [], files: [], reason: 'not-open' });
  assert.deepEqual(calls.map((c) => c.method), ['GET', 'GET']);
});

test("a retried close that finds Steward's re-cut marker on the closed PR reads as closed, in each mode", async () => {
  for (const red of [undefined, { sha: 'h1', checks: ['x'] }]) {
    const calls = scriptGitHub(conflictRoutes({ closed: true }, [{ body: recutComment([], []) }]));
    assert.deepEqual(await closeConflictingFixPr(PR, 'recut', red), { closed: true, siblings: [], files: [] });
    assert.deepEqual(calls.map((c) => c.method), ['GET', 'GET']);
  }
});

const RED_CHECK = 'axe-core Playwright audit and goldens';
const HEAD = 'h0123456789';

function rollup(nodes: Record<string, unknown>[], oid = HEAD) {
  return { data: { repository: { pullRequest: { commits: { nodes: [{ commit: { oid, statusCheckRollup: { contexts: { nodes } } } }] } } } } };
}

const RED_ROLLUP = [
  { __typename: 'CheckRun', name: RED_CHECK, status: 'COMPLETED', conclusion: 'FAILURE', isRequired: true },
  { __typename: 'CheckRun', name: 'Site tests & astro check', status: 'COMPLETED', conclusion: 'SUCCESS', isRequired: true },
  { __typename: 'CheckRun', name: 'Benchmark tests', status: 'COMPLETED', conclusion: 'SKIPPED', isRequired: true },
  { __typename: 'CheckRun', name: 'Playwright accessibility guard (1/2)', status: 'COMPLETED', conclusion: 'FAILURE', isRequired: false },
  { __typename: 'StatusContext', context: 'Vercel', state: 'FAILURE', isRequired: false },
];

function redPr(over: Record<string, unknown> = {}) {
  return { state: 'open', merged: false, mergeable: true, mergeable_state: 'blocked', head: { sha: HEAD, ref: 'steward/fix-attempt/mattpyle-com/k/2026-12-20T085346Z-1' }, ...over };
}

async function stillOpen(run: Promise<unknown>): Promise<void> {
  await assert.rejects(run, (err: unknown) => (err as ApplicationFailure).type === 'PrStillOpen');
}

function withRedSetting(on: boolean): void {
  if (on) process.env.STEWARD_FIX_REPORT_RED = 'true';
  else delete process.env.STEWARD_FIX_REPORT_RED;
}

afterEach(() => withRedSetting(false));

test('with the setting on, a fix branch red on a required check is red; a skipped required check and an advisory failure pass', async () => {
  withRedSetting(true);
  scriptGitHub({ [`GET /repos/${SITE_REPO}/pulls/402`]: redPr(), 'POST /graphql': rollup(RED_ROLLUP) });
  assert.deepEqual(await awaitFixPrMerge(PR, { reportConflict: true, retestAfter: HEAD }), {
    prUrl: PR,
    state: 'red',
    mergeSha: null,
    at: null,
    headSha: HEAD,
    checks: [RED_CHECK],
  });
});

test('the setting off returns no red and makes no checks read', async () => {
  withRedSetting(false);
  const calls = scriptGitHub({ [`GET /repos/${SITE_REPO}/pulls/402`]: redPr(), 'POST /graphql': rollup(RED_ROLLUP) });
  await stillOpen(awaitFixPrMerge(PR, { reportConflict: true }));
  assert.ok(!calls.some((c) => c.path === '/graphql'));
});

test('a head branch without the fix attempt prefix returns no red and makes no checks read', async () => {
  withRedSetting(true);
  const calls = scriptGitHub({ [`GET /repos/${SITE_REPO}/pulls/402`]: redPr({ head: { sha: HEAD, ref: 'claude/issue-101-20261030-0400' } }), 'POST /graphql': rollup(RED_ROLLUP) });
  await stillOpen(awaitFixPrMerge(PR));
  assert.ok(!calls.some((c) => c.path === '/graphql'));
});

test('skipRed on the head sha, or a PR that is not blocked, makes no checks read', async () => {
  withRedSetting(true);
  for (const [pr, options] of [
    [redPr(), { skipRed: HEAD }],
    [redPr({ mergeable_state: 'unstable' }), {}],
  ] as const) {
    const calls = scriptGitHub({ [`GET /repos/${SITE_REPO}/pulls/402`]: pr, 'POST /graphql': rollup(RED_ROLLUP) });
    await stillOpen(awaitFixPrMerge(PR, options));
    assert.ok(!calls.some((c) => c.path === '/graphql'), JSON.stringify(options));
  }
});

test('a required check still running, or a rollup on another sha, is no red yet', async () => {
  withRedSetting(true);
  const running = [...RED_ROLLUP, { __typename: 'CheckRun', name: 'Steward tests & tsc', status: 'IN_PROGRESS', conclusion: null, isRequired: true }];
  scriptGitHub({ [`GET /repos/${SITE_REPO}/pulls/402`]: redPr(), 'POST /graphql': rollup(running) });
  await stillOpen(awaitFixPrMerge(PR));
  const pending = [...RED_ROLLUP, { __typename: 'StatusContext', context: 'required-status', state: 'PENDING', isRequired: true }];
  scriptGitHub({ [`GET /repos/${SITE_REPO}/pulls/402`]: redPr(), 'POST /graphql': rollup(pending) });
  await stillOpen(awaitFixPrMerge(PR));
  scriptGitHub({ [`GET /repos/${SITE_REPO}/pulls/402`]: redPr(), 'POST /graphql': rollup(RED_ROLLUP, 'other-sha') });
  await stillOpen(awaitFixPrMerge(PR));
});

test("a person's push is reported before red", async () => {
  withRedSetting(true);
  scriptGitHub({ [`GET /repos/${SITE_REPO}/pulls/402`]: redPr(), 'POST /graphql': rollup(RED_ROLLUP) });
  assert.equal((await awaitFixPrMerge(PR, { retestAfter: 'tested-sha' })).state, 'pushed');
});

function redCloseRoutes(state: { closed: boolean }, pr: Record<string, unknown>, nodes: Record<string, unknown>[], comments: { body: string }[] = []) {
  return {
    [`GET /repos/${SITE_REPO}/pulls/402`]: () => (state.closed ? { ...pr, state: 'closed' } : pr),
    'POST /graphql': rollup(nodes),
    [`GET /repos/${SITE_REPO}/issues/402/comments?per_page=100`]: comments,
    [`POST /repos/${SITE_REPO}/issues/402/comments`]: { id: 1 },
    [`PATCH /repos/${SITE_REPO}/pulls/402`]: () => {
      state.closed = true;
      return { state: 'closed' };
    },
  };
}

test('the red close names the failed checks, scans no siblings, and closes', async () => {
  const state = { closed: false };
  const calls = scriptGitHub(redCloseRoutes(state, redPr(), RED_ROLLUP));
  assert.deepEqual(await closeConflictingFixPr(PR, 'recut', { sha: HEAD, checks: [RED_CHECK] }), { closed: true, siblings: [], files: [] });
  assert.equal(state.closed, true);
  assert.ok(!calls.some((c) => c.path.startsWith(`/repos/${SITE_REPO}/pulls?`) || c.path.includes('/files')), 'no sibling scan');
  const comment = calls.find((c) => c.method === 'POST' && c.path.endsWith('/comments'))?.body.body as string;
  assert.match(comment, /^<!-- steward:recut -->\n/);
  assert.ok(comment.includes(`A required check failed on ${HEAD.slice(0, 7)}: \`${RED_CHECK}\`.`), comment);
  assert.match(comment, /a new fix attempt is cut from the new `master`\.$/);
});

test('the red close answers moved, and closes nothing, when the head moved or the check is no longer red', async () => {
  for (const [pr, nodes] of [
    [redPr({ head: { sha: 'newer', ref: 'steward/fix-attempt/x' } }), RED_ROLLUP],
    [redPr(), RED_ROLLUP.map((n) => ({ ...n, conclusion: 'SUCCESS' }))],
  ] as const) {
    const state = { closed: false };
    const calls = scriptGitHub(redCloseRoutes(state, pr, nodes));
    assert.deepEqual(await closeConflictingFixPr(PR, 'recut', { sha: HEAD, checks: [RED_CHECK] }), { closed: false, siblings: [], files: [], reason: 'moved' });
    assert.ok(!calls.some((c) => c.method !== 'GET' && c.path !== '/graphql'), 'no comment and no close');
  }
});

test('a retried red close posts no second comment', async () => {
  const state = { closed: false };
  const calls = scriptGitHub(redCloseRoutes(state, redPr(), RED_ROLLUP, [{ body: recutComment([], [], 'recut', { sha: HEAD, checks: [RED_CHECK] }) }]));
  await closeConflictingFixPr(PR, 'cap', { sha: HEAD, checks: [RED_CHECK] });
  assert.equal(calls.filter((c) => c.method === 'POST' && c.path.endsWith('/comments')).length, 0);
  assert.equal(calls.filter((c) => c.method === 'PATCH').length, 1);
});

test('with no sibling found the comment still says why it closed', () => {
  assert.match(recutComment([], []), /It conflicts with `master` since another change merged\./);
});

test('the close comment says what follows, by how the PR is closed, and every form keeps the marker (STW-773)', () => {
  const action = recutComment([SIBLING], []);
  assert.match(action, /a new issue opens for the same finding/, 'an Action PR keeps its text');
  assert.equal(recutComment([SIBLING], [], undefined), action);
  const recut = recutComment([SIBLING], [], 'recut');
  assert.match(recut, /a new fix attempt is cut from the new `master`\.$/);
  assert.doesNotMatch(recut, /a new issue opens/);
  const cap = recutComment([SIBLING], [], 'cap');
  assert.match(cap, /re-cut this fix twice for this request, so it does not re-cut it a third time/);
  assert.doesNotMatch(cap, /a new issue opens|The fix is re-cut/);
  for (const comment of [action, recut, cap]) {
    assert.match(comment, /^<!-- steward:recut -->\n/);
    assert.match(comment, /It conflicts with `master` since https:\/\/github\.com\/.+\/pull\/401 merged\./);
  }
});

test('the mode picks the comment closeConflictingFixPr posts, and a retry on any mode posts nothing twice (STW-773)', async () => {
  for (const mode of ['recut', 'cap'] as const) {
    const state = { closed: false };
    const calls = scriptGitHub(conflictRoutes(state));
    await closeConflictingFixPr(PR, mode);
    assert.equal(calls.find((c) => c.method === 'POST')?.body.body, recutComment([SIBLING], ['public/.well-known/mcp-server'], mode), mode);
    const again = scriptGitHub(conflictRoutes({ closed: false }, [{ body: recutComment([SIBLING], [], mode) }]));
    await closeConflictingFixPr(PR, mode);
    assert.equal(again.filter((c) => c.method === 'POST').length, 0, `${mode}: the marker is kept`);
  }
});

test('a finding whose cause names no path is granted by the activity, with no dispatcher', async () => {
  const path = `sites/mattpyle-com/findings/${OPPORTUNITY_KEY}.md`;
  fake = installFakeGitHub({ defaultBranch: 'main', seed: { [path]: OPPORTUNITY_FINDING } });
  const requested = await requestFixSlot({
    repo: 'mattpyle/argus',
    site: 'mattpyle-com',
    key: OPPORTUNITY_KEY,
    findingPath: path,
    workflowId: `finding/mattpyle-com/${OPPORTUNITY_KEY}`,
    ticket: 1,
    at: '2026-10-30T20:00:00.000Z',
  });
  assert.deepEqual(requested, { paths: [], dispatched: false });
});

test("a re-cut request adds the closed pull request's files to the paths its cause names, and the slot request carries them all", async () => {
  const sent: unknown[] = [];
  const fakeClient = {
    workflow: { signalWithStart: async (_type: string, options: { signalArgs: unknown[] }) => void sent.push(options.signalArgs[0]) },
    withAbortSignal: <T>(_signal: AbortSignal, fn: () => T) => fn(),
  };
  const client = fakeClient as unknown as Client;
  const path = 'sites/mattpyle-com/findings/defect.md';
  fake = installFakeGitHub({ defaultBranch: 'main', seed: { [path]: DEFECT_FINDING } });
  const named = causePaths(parseFindingBody(DEFECT_FINDING).cause);
  const requested = await new MockActivityEnvironment(undefined, { client }).run(() =>
    requestFixSlot({
      repo: 'mattpyle/argus',
      site: 'mattpyle-com',
      key: 'defect',
      findingPath: path,
      workflowId: 'finding/mattpyle-com/defect',
      ticket: 2,
      at: '2026-10-30T20:00:00.000Z',
      extraPaths: ['src/lib/changed.ts', named[0]!],
    }),
  );
  const expected = [...new Set([...named, 'src/lib/changed.ts'])].sort();
  assert.deepEqual(requested, { paths: expected, dispatched: true });
  assert.deepEqual((sent[0] as { paths: string[] }).paths, expected);
});

test("a finding whose cause names no path stays undispatched even with a re-cut's files", async () => {
  const path = `sites/mattpyle-com/findings/${OPPORTUNITY_KEY}.md`;
  fake = installFakeGitHub({ defaultBranch: 'main', seed: { [path]: OPPORTUNITY_FINDING } });
  const requested = await requestFixSlot({
    repo: 'mattpyle/argus',
    site: 'mattpyle-com',
    key: OPPORTUNITY_KEY,
    findingPath: path,
    workflowId: `finding/mattpyle-com/${OPPORTUNITY_KEY}`,
    ticket: 2,
    at: '2026-10-30T20:00:00.000Z',
    extraPaths: ['src/lib/changed.ts'],
  });
  assert.deepEqual(requested, { paths: [], dispatched: false });
});
