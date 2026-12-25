import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationFailure } from '@temporalio/activity';
import { MockActivityEnvironment } from '@temporalio/testing';
import { installFakeGitHub, type FakeGitHub } from '../helpers/fake-github.js';
import { installFakeAppCredentials, type FakeAppCredentials } from '../helpers/fake-github-app.js';
import {
  awaitFixPrMerge,
  awaitProductionDeploy,
  readProductionDeploy,
  writeFindingReturned,
} from '../../src/activities/findings.js';
import { compareContains, liveDeployment, setFindingReturned } from '../../src/lib/findings.js';
import { parseFrontmatter } from '../../src/lib/frontmatter.js';
import { DEFECT_KEY, FIXING_FINDING, FIX_PR } from '../helpers/finding-fixtures.js';

const SITE_REPO = 'mattpyle/mattpyle.com-website';
const FINDING = `sites/mattpyle-com/findings/${DEFECT_KEY}.md`;
const INDEX = 'sites/mattpyle-com/findings/INDEX.md';
const AT = '2026-10-13T19:00:00.000Z';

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

test('the live deployment is the newest success, skipping newer pending or failed ones', () => {
  assert.equal(
    liveDeployment([
      { id: 3, sha: 'c3', state: 'in_progress' },
      { id: 2, sha: 'c2', state: 'failure' },
      { id: 1, sha: 'c1', state: 'success' },
    ])?.sha,
    'c1',
  );
  assert.equal(liveDeployment([{ id: 1, sha: 'c1', state: 'pending' }]), undefined);
});

test('a compare contains the merge commit when the live commit is identical or ahead', () => {
  assert.equal(compareContains('identical'), true);
  assert.equal(compareContains('ahead'), true);
  assert.equal(compareContains('behind'), false);
  assert.equal(compareContains('diverged'), false);
});

test('the return write sets approved and adds one note per closed PR, idempotently', () => {
  const once = setFindingReturned(FIXING_FINDING, FIX_PR, AT);
  assert.equal(parseFrontmatter(once).data.status, 'approved');
  assert.match(once, /\n## Fix attempts\n\n- 2026-10-13T19:00:00.000Z: https:\/\/github.com\/.+\/pull\/312 closed unmerged\. The finding is approved again\.\n$/);
  assert.equal(setFindingReturned(once, FIX_PR, AT), once, 'a retry adds nothing');

  const second = setFindingReturned(once.replace('status: approved', 'status: fixing'), `${FIX_PR.slice(0, -3)}401`, '2026-10-14T01:00:00.000Z');
  const notes = second.split('\n').filter((line) => line.startsWith('- 2026-'));
  assert.equal(notes.length, 2, 'the earlier attempt stays');
  assert.match(notes[1], /pull\/401 closed unmerged/);
});

test('an open PR is a retryable PrStillOpen', async () => {
  scriptGitHub({ [`/repos/${SITE_REPO}/pulls/312`]: { state: 'open', merged: false } });
  await rejectsWith(awaitFixPrMerge(FIX_PR), 'PrStillOpen', false);
});

function inWait<T>(scheduleToCloseTimeoutMs: number, sinceScheduleMs: number, run: () => Promise<T>): Promise<T> {
  const env = new MockActivityEnvironment({ scheduleToCloseTimeoutMs, scheduledTimestampMs: Date.now() - sinceScheduleMs });
  return env.run(run) as Promise<T>;
}

function delayOf(err: ApplicationFailure): number | undefined {
  return typeof err.nextRetryDelay === 'number' ? err.nextRetryDelay : undefined;
}

const MINUTE = 60_000;
const THIRTY_DAYS = 30 * 24 * 60 * MINUTE;

test('the merge wait asks for its next attempt in 5 minutes in its first hour, 30 after it, and 60 with no bound', async () => {
  scriptGitHub({ [`/repos/${SITE_REPO}/pulls/312`]: { state: 'open', merged: false } });
  const first = await rejectsWith(inWait(THIRTY_DAYS, 10 * MINUTE, () => awaitFixPrMerge(FIX_PR)), 'PrStillOpen', false);
  assert.equal(delayOf(first), 5 * MINUTE);
  const later = await rejectsWith(inWait(THIRTY_DAYS, 3 * 60 * MINUTE, () => awaitFixPrMerge(FIX_PR)), 'PrStillOpen', false);
  assert.equal(delayOf(later), 30 * MINUTE);
  const unbounded = await rejectsWith(inWait(0, 10 * MINUTE, () => awaitFixPrMerge(FIX_PR)), 'PrStillOpen', false);
  assert.equal(delayOf(unbounded), 60 * MINUTE);
});

test('a merged PR with no merge commit yet is asked again in 5 minutes, however long the wait has run', async () => {
  scriptGitHub({ [`/repos/${SITE_REPO}/pulls/312`]: { state: 'closed', merged: true, merge_commit_sha: null } });
  const err = await rejectsWith(inWait(THIRTY_DAYS, 5 * 60 * MINUTE, () => awaitFixPrMerge(FIX_PR)), 'PrStillOpen', false);
  assert.equal(delayOf(err), 5 * MINUTE);
});

test('a merged PR returns its merge commit, and a closed one returns closed with none', async () => {
  scriptGitHub({
    [`/repos/${SITE_REPO}/pulls/312`]: { state: 'closed', merged: true, merge_commit_sha: 'abc123', merged_at: AT },
  });
  assert.deepEqual(await awaitFixPrMerge(FIX_PR), { prUrl: FIX_PR, state: 'merged', mergeSha: 'abc123', at: AT });

  scriptGitHub({ [`/repos/${SITE_REPO}/pulls/312`]: { state: 'closed', merged: false, closed_at: AT } });
  assert.deepEqual(await awaitFixPrMerge(FIX_PR), { prUrl: FIX_PR, state: 'closed', mergeSha: null, at: AT });
});

test('a URL that is not a PR fails at once rather than polling for a month', async () => {
  await rejectsWith(awaitFixPrMerge('https://github.com/mattpyle/argus/issues/3'), 'FindingMalformed', true);
});

const DEPLOYS = `/repos/${SITE_REPO}/deployments?environment=Production&per_page=10`;
const status = (id: number) => `/repos/${SITE_REPO}/deployments/${id}/statuses?per_page=1`;
const input = { repo: SITE_REPO, mergeSha: 'm1', environment: 'Production' };
const PR_312 = `/repos/${SITE_REPO}/pulls/312`;
const mergedPr = { state: 'closed', merged: true, merge_commit_sha: 'm1', merged_at: AT };

test('production serving the merge commit itself ends the wait without a compare', async () => {
  const calls = scriptGitHub({ [DEPLOYS]: [{ id: 7, sha: 'm1' }], [status(7)]: [{ state: 'success' }] });
  assert.deepEqual(await awaitProductionDeploy(input), { liveSha: 'm1', deploymentId: 7 });
  assert.ok(!calls.some((c) => c.includes('/compare/')));
});

test('a later live commit that contains the merge ends the wait: the two-merges case', async () => {
  const calls = scriptGitHub({
    [DEPLOYS]: [{ id: 9, sha: 'm2' }, { id: 8, sha: 'm1' }],
    [status(9)]: [{ state: 'success' }],
    [`/repos/${SITE_REPO}/compare/m1...m2`]: { status: 'ahead' },
  });
  assert.deepEqual(await awaitProductionDeploy(input), { liveSha: 'm2', deploymentId: 9 });
  assert.ok(!calls.includes(status(8)), 'nothing older than the live deployment is read');
});

test('a live commit that predates the merge, or none at all, is a retryable DeployNotLive', async () => {
  scriptGitHub({
    [DEPLOYS]: [{ id: 8, sha: 'm1' }, { id: 6, sha: 'old' }],
    [status(8)]: [{ state: 'in_progress' }],
    [status(6)]: [{ state: 'success' }],
    [`/repos/${SITE_REPO}/compare/m1...old`]: { status: 'behind' },
  });
  const err = await rejectsWith(awaitProductionDeploy(input), 'DeployNotLive', false);
  assert.match(err.message, /serves old, which does not contain m1 \(behind\)/);

  scriptGitHub({ [DEPLOYS]: [] });
  await rejectsWith(awaitProductionDeploy(input), 'DeployNotLive', false);
});

const vercelSays = (description: string) => ({
  data: {
    repository: {
      object: { statusCheckRollup: { contexts: { nodes: [{ __typename: 'StatusContext', context: 'Vercel', state: 'SUCCESS', description }] } } },
    },
  },
});
const mergeAfterTheLiveBuild = {
  [DEPLOYS]: [{ id: 6, sha: 'old' }],
  [status(6)]: [{ state: 'success' }],
  [`/repos/${SITE_REPO}/compare/m1...old`]: { status: 'behind' },
};

test('a merge that Vercel skipped, because it changes nothing on the site, ends the wait with no deployment', async () => {
  scriptGitHub({ ...mergeAfterTheLiveBuild, '/graphql': vercelSays('Canceled by Ignored Build Step') });
  assert.deepEqual(await awaitProductionDeploy(input), { liveSha: 'm1', deploymentId: null });

  scriptGitHub({ ...mergeAfterTheLiveBuild, [PR_312]: mergedPr, '/graphql': vercelSays('Canceled by Ignored Build Step') });
  const read = await readProductionDeploy({ prUrl: FIX_PR, environment: 'Production', requireLive: true });
  assert.deepEqual([read.contains, read.liveSha, read.deploymentId], [true, 'm1', null]);
});

test('any other Vercel status on the merge keeps the wait', async () => {
  scriptGitHub({ ...mergeAfterTheLiveBuild, '/graphql': vercelSays('Deployment has completed') });
  await rejectsWith(awaitProductionDeploy(input), 'DeployNotLive', false);
});

test('the deploy wait asks for its next attempt in 2 minutes in its first hour, 30 after it, and 60 with no bound', async () => {
  scriptGitHub({ [DEPLOYS]: [] });
  const day = 24 * 60 * MINUTE;
  assert.equal(delayOf(await rejectsWith(inWait(day, MINUTE, () => awaitProductionDeploy(input)), 'DeployNotLive', false)), 2 * MINUTE);
  assert.equal(delayOf(await rejectsWith(inWait(day, 2 * 60 * MINUTE, () => awaitProductionDeploy(input)), 'DeployNotLive', false)), 30 * MINUTE);
  assert.equal(delayOf(await rejectsWith(inWait(0, MINUTE, () => awaitProductionDeploy(input)), 'DeployNotLive', false)), 60 * MINUTE);
});

function rejectGitHub(status: number): void {
  appAuth?.restore();
  appAuth = installFakeAppCredentials();
  globalThis.fetch = appAuth.wrap((async () =>
    new Response(JSON.stringify({ message: 'Bad credentials' }), { status, headers: { 'Content-Type': 'application/json' } })) as typeof fetch);
}

test('a 401 during the merge wait is a retryable AuthError, so the wait outlives a token rotation', async () => {
  rejectGitHub(401);
  const err = await rejectsWith(awaitFixPrMerge(FIX_PR), 'AuthError', false);
  assert.match(err.message, /GitHub rejected the credential \(401\): Bad credentials/);
});

test('a 403 during the merge wait and a 401 during the deploy wait are retryable too', async () => {
  rejectGitHub(403);
  await rejectsWith(awaitFixPrMerge(FIX_PR), 'AuthError', false);
  rejectGitHub(401);
  await rejectsWith(awaitProductionDeploy(input), 'AuthError', false);
});

test('a 401 during a write is still a permanent AuthError', async () => {
  rejectGitHub(401);
  await rejectsWith(
    writeFindingReturned({ repo: 'mattpyle/argus', site: 'mattpyle-com', key: DEFECT_KEY, findingPath: FINDING, indexPath: INDEX, prUrl: FIX_PR, at: AT }),
    'AuthError',
    true,
  );
});

test('a live commit that contains the fix PR merge is contained, with the merge, the live commit and the deployment', async () => {
  const calls = scriptGitHub({
    [PR_312]: mergedPr,
    [DEPLOYS]: [{ id: 9, sha: 'm2' }],
    [status(9)]: [{ state: 'success' }],
    [`/repos/${SITE_REPO}/compare/m1...m2`]: { status: 'ahead' },
  });
  const read = await readProductionDeploy({ prUrl: FIX_PR, environment: 'Production' });
  assert.equal(read.contains, true);
  assert.equal(read.mergeSha, 'm1');
  assert.equal(read.liveSha, 'm2');
  assert.equal(read.deploymentId, 9);
  assert.equal(read.why, '');
  assert.ok(!Number.isNaN(Date.parse(read.readAt)));
  assert.equal(calls.filter((c) => c === DEPLOYS).length, 1, 'one read, no polling');
});

test('a live commit that does not contain the merge, or no live deployment, is an answer rather than a retry', async () => {
  scriptGitHub({
    [PR_312]: mergedPr,
    [DEPLOYS]: [{ id: 6, sha: 'old' }],
    [status(6)]: [{ state: 'success' }],
    [`/repos/${SITE_REPO}/compare/m1...old`]: { status: 'behind' },
  });
  const behind = await readProductionDeploy({ prUrl: FIX_PR, environment: 'Production' });
  assert.equal(behind.contains, false);
  assert.equal(behind.liveSha, 'old');
  assert.match(behind.why, /serves old, which does not contain m1 \(behind\)/);

  scriptGitHub({ [PR_312]: mergedPr, [DEPLOYS]: [] });
  const none = await readProductionDeploy({ prUrl: FIX_PR, environment: 'Production' });
  assert.equal(none.contains, false);
  assert.equal(none.liveSha, null);
  assert.match(none.why, /No Production deployment .+ has succeeded yet/);

  scriptGitHub({ [PR_312]: { state: 'open', merged: false, merge_commit_sha: 'test-merge' } });
  const open = await readProductionDeploy({ prUrl: FIX_PR, environment: 'Production' });
  assert.equal(open.contains, false);
  assert.match(open.why, /pull\/312 has no merge commit/);
});

test('with requireLive, a production that does not contain the merge is a retryable FixNotLive (STW-653)', async () => {
  scriptGitHub({
    [PR_312]: mergedPr,
    [DEPLOYS]: [{ id: 6, sha: 'old' }],
    [status(6)]: [{ state: 'success' }],
    [`/repos/${SITE_REPO}/compare/m1...old`]: { status: 'behind' },
  });
  await assert.rejects(readProductionDeploy({ prUrl: FIX_PR, environment: 'Production', requireLive: true }), (err: unknown) => {
    assert.ok(err instanceof ApplicationFailure, String(err));
    assert.equal(err.type, 'FixNotLive');
    assert.equal(err.nonRetryable, false, 'the verify child retries it in its two phases');
    assert.match(err.message, /does not contain m1 yet: .*serves old/);
    return true;
  });
});

const INDEX_TEXT = [
  '# Findings index',
  '',
  `${DEFECT_KEY} | fixing | defect | defect-hunt | A row reads "100/100 (Fail)" | Approved by Matt.`,
  '',
].join('\n');

const returnInput = {
  repo: 'mattpyle/argus',
  site: 'mattpyle-com',
  key: DEFECT_KEY,
  findingPath: FINDING,
  indexPath: INDEX,
  prUrl: FIX_PR,
  at: AT,
};

test('a closed PR writes approved into the file and the index line, keeping the verdict reason', async () => {
  fake = installFakeGitHub({ defaultBranch: 'main', seed: { [FINDING]: FIXING_FINDING, [INDEX]: INDEX_TEXT } });
  const written = await writeFindingReturned(returnInput);
  assert.ok(written.findingCommitSha && written.indexCommitSha);
  assert.equal(parseFrontmatter(fake.file('main', FINDING)!.text).data.status, 'approved');
  assert.equal(
    fake.file('main', INDEX)!.text.split('\n')[2],
    `${DEFECT_KEY} | approved | defect | defect-hunt | A row reads "100/100 (Fail)" | Approved by Matt.`,
  );

  const again = await writeFindingReturned(returnInput);
  assert.equal(again.commitSha, null, 'a retry makes no commit');
});

test('a finding someone else moved is not overruled', async () => {
  fake = installFakeGitHub({
    defaultBranch: 'main',
    seed: { [FINDING]: FIXING_FINDING.replace('status: fixing', 'status: rejected'), [INDEX]: INDEX_TEXT },
  });
  await rejectsWith(writeFindingReturned(returnInput), 'FindingMoved', true);
});
