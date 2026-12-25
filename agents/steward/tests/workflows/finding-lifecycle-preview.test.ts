import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationFailure } from '@temporalio/activity';
import {
  findingStateQuery,
  OPEN_UNTIL_VERIFIED_PATCH,
  resumeUpdate,
  type FindingState,
  type FindingWorkflowResult,
} from '../../src/workflows/finding.js';
import type { RunFindingChecksInput } from '../../src/activities/verify-finding.js';
import { FIX_PR } from '../helpers/finding-fixtures.js';
import { parkedRun, requestResume } from '../../src/lib/finding-resume.js';
import {
  client,
  env,
  input,
  lifecycle,
  merged,
  notYet,
  PR_1,
  startApproved,
  type Script,
  untilRecorded,
  untilState,
  useServer,
  withWorkers,
} from '../helpers/finding-lifecycle.js';
import { skipResult } from '../helpers/test-env.js';

useServer();

test('a check fails on production: the run parks at verify, says so once on the PR, and a resume that passes ends it resolved', async () => {
  const script: Script = {
    merge: { [PR_1]: { openPolls: 0, outcome: merged(PR_1, 'm1') } },
    deploys: [[{ id: 2, sha: 'm1', state: 'success' }]],
    passes: false,
  };
  const mocks = lifecycle(script);
  const result = await withWorkers(mocks, async () => {
    const handle = await startApproved('reopened');
    const parked = await untilState(handle, (s) => s.step === 'parked', 'parked');
    assert.equal(parked.parked?.kind, 'checks-failed');
    assert.equal(parked.parked?.stage, 'verify');
    assert.match(parked.parked?.reason ?? '', /^Production at m1 failed check 1 \(text on https:\/\/www\.mattpyle\.com\/scorecard\/\) expected contains "1 axe violation \(Fail\)" and measured 0 occurrences\. The finding is reopened\.$/);
    assert.match(parked.parked?.moves ?? '', /steward finding resume .+ verifies again; `steward finding fix .+` starts a new fix attempt\.$/);
    assert.equal(mocks.seen.verification?.verification.status, 'reopened', 'the child wrote the file reopened');
    const memo = (await handle.describe()).memo as Record<string, unknown> | undefined;
    assert.match(String(memo?.waitsFor), /^parked at verify \(checks failed\): Production at m1 failed/);
    await untilRecorded(() => mocks.seen.comments.length > 0, 'the park comment');
    assert.equal(mocks.seen.comments.length, 1, 'one comment on the PR');
    assert.equal(mocks.seen.comments[0].prUrl, PR_1);
    assert.match(mocks.seen.comments[0].body, /^Steward verified this fix on production, and a check failed\./);
    assert.match(mocks.seen.comments[0].marker, /^<!-- steward-finding-park mattpyle-com\/.+ attempt-1 park-checks-failed-verify -->$/);

    const again = await handle.executeUpdate(resumeUpdate, { args: [{ source: 'cli', at: '2026-10-14T09:00:00Z' }] });
    assert.deepEqual(again, { stage: 'verify', attempt: 1 });
    await untilState(handle, (s) => s.step === 'parked' && mocks.calls.filter((c) => c === 'writeFindingVerification:reopened').length === 2, 'parked a second time');
    assert.equal(mocks.seen.comments.length, 1, 'a repeat adds no comment');

    script.passes = true;
    const key = handle.workflowId.split('/')[2];
    assert.equal((await parkedRun(client, 'mattpyle-com', key))?.parked?.stage, 'verify');
    const resumed = await requestResume(client, 'mattpyle-com', key, '2026-10-15T09:00:00Z');
    assert.equal(resumed.workflowId, handle.workflowId);
    return (await handle.result()) as FindingWorkflowResult;
  });

  assert.equal(result.outcome, 'resolved');
  assert.equal(mocks.seen.comments.length, 1, 'neither resume added a comment');
  assert.equal(mocks.calls.at(-1), 'writeFindingVerification:resolved');
  assert.equal(mocks.calls.filter((c) => c === 'fixBaseCheck').length, 1, 'no second fix was started by the run');
});

test('merged and deployed, and the finding has no verify block: confirmed by the deploy, written resolved', async () => {
  const mocks = lifecycle({
    merge: { [PR_1]: { openPolls: 0, outcome: merged(PR_1, 'm1') } },
    deploys: [[{ id: 2, sha: 'm1', state: 'success' }]],
    noBlock: true,
  });
  const result = await withWorkers(mocks, async () => skipResult(env, await startApproved('confirmed')));

  assert.equal(result.outcome, 'confirmed');
  assert.match(result.note ?? '', /^Confirmed by its deploy: production serves m1, which contains m1\. No check could measure the fix\.$/);
  assert.equal(result.liveSha, 'm1');
  assert.ok(!mocks.calls.includes('runFindingChecks'));
  assert.deepEqual(mocks.calls.slice(-5), [
    'readFinding',
    'readFixPr',
    'readVerifyBlock',
    'readProductionDeploy',
    'writeFindingVerification:resolved',
  ]);
  assert.equal(mocks.seen.verification?.verification.deploy?.prUrl, FIX_PR, 'the PR the finding names');
  assert.deepEqual(mocks.seen.verification?.verification.rows, []);
});

test('no verify block, and production does not yet contain the fix: the verify retries in its slow phase until it does, then confirms', async () => {
  const mocks = lifecycle({
    merge: { [PR_1]: { openPolls: 0, outcome: merged(PR_1, 'm1') } },
    deploys: [[{ id: 2, sha: 'm1', state: 'success' }]],
    noBlock: true,
    liveFromRead: 5,
  });
  const result = await withWorkers(mocks, async () => skipResult(env, await startApproved('not-contained')));

  assert.equal(result.outcome, 'confirmed');
  assert.equal(mocks.liveReads(), 5);
  assert.equal(mocks.seen.comments.length, 0, 'nobody is told');
  assert.equal(mocks.calls.at(-1), 'writeFindingVerification:resolved');
});

async function finalState(handle: { workflowId: string }): Promise<FindingState> {
  return await client.workflow.getHandle(handle.workflowId).query(findingStateQuery);
}

const mergedAtOnce = { [PR_1]: { openPolls: 0, outcome: merged(PR_1, 'm1') } };
const liveAtOnce = [[{ id: 2, sha: 'm1', state: 'success' as const }]];

test('the preview test: a failing check is reported with its measured value, and the run waits on the merge as before', async () => {
  const mocks = lifecycle({ merge: mergedAtOnce, deploys: liveAtOnce, previewPasses: false, previewPolls: 2 });
  let state!: FindingState;
  const result = await withWorkers(mocks, async () => {
    const handle = await startApproved('preview-fails');
    const done = await skipResult(env, handle);
    state = await finalState(handle);
    return done;
  });

  assert.equal(mocks.seen.previews.length, 3, 'two "not yet" polls, then the preview');
  assert.equal(mocks.seen.reports.length, 1);
  const report = mocks.seen.reports[0];
  assert.equal(report.prUrl, PR_1);
  assert.equal(report.sha, 'head-sha-1');
  assert.equal(report.results?.[0].pass, false);
  assert.equal(report.results?.[0].expected, 'contains "1 axe violation (Fail)"');
  assert.equal(report.results?.[0].measured, '0 occurrences');
  assert.equal(state.previewResult, 'check 1 of 1 fails on the preview; PR marked draft');
  assert.equal(result.outcome, 'resolved');
  assert.ok(mocks.calls.indexOf('reportPreviewChecks') < mocks.calls.indexOf('awaitFixPrMerge:merged'), 'the preview test comes first');
});

test('the preview test: every check passing is reported, and the line says so', async () => {
  const mocks = lifecycle({ merge: mergedAtOnce, deploys: liveAtOnce });
  let state!: FindingState;
  await withWorkers(mocks, async () => {
    const handle = await startApproved('preview-passes');
    const done = await skipResult(env, handle);
    state = await finalState(handle);
    return done;
  });
  assert.equal(mocks.seen.reports.length, 1);
  assert.equal(mocks.seen.reports[0].results?.[0].pass, true);
  assert.equal(state.previewResult, '1 of 1 check passes on the preview');
});

test('the preview test: a finding with no checks skips the step, waits for no preview and posts nothing', async () => {
  const mocks = lifecycle({ merge: mergedAtOnce, deploys: liveAtOnce, noBlock: true });
  let state!: FindingState;
  await withWorkers(mocks, async () => {
    const handle = await startApproved('preview-skipped');
    const done = await skipResult(env, handle);
    state = await finalState(handle);
    return done;
  });
  assert.deepEqual(mocks.seen.previews, []);
  assert.deepEqual(mocks.seen.reports, []);
  assert.equal(state.previewResult, 'skipped: the finding has no checks');
});

test('the preview test: a preview that never comes is unmeasured after 30 minutes, and the merge wait goes on', async () => {
  const mocks = lifecycle({ merge: mergedAtOnce, deploys: liveAtOnce, previewNever: true });
  let state!: FindingState;
  const result = await withWorkers(mocks, async () => {
    const handle = await startApproved('preview-never');
    const done = await skipResult(env, handle);
    state = await finalState(handle);
    return done;
  });
  assert.equal(state.previewResult, 'unmeasured: No Preview deployment of the PR head was ready within 30 minutes.');
  assert.equal(mocks.seen.reports[0].results, null);
  assert.equal(mocks.seen.reports[0].note, 'No Preview deployment of the PR head was ready within 30 minutes.');
  assert.deepEqual(mocks.seen.previewRuns, [], 'no check ran');
  assert.equal(result.outcome, 'resolved');
});

test('the preview test: a preview Vercel skipped is asked for once, no check runs before the merge, and the run goes on', async () => {
  const mocks = lifecycle({ merge: mergedAtOnce, deploys: liveAtOnce, previewSkipped: true });
  let state!: FindingState;
  const result = await withWorkers(mocks, async () => {
    const handle = await startApproved('preview-not-built');
    const done = await skipResult(env, handle);
    state = await finalState(handle);
    return done;
  });
  assert.equal(mocks.seen.previews.length, 1);
  assert.deepEqual(mocks.seen.previewRuns, []);
  assert.ok(mocks.calls.indexOf('runFindingChecks') > mocks.calls.indexOf('awaitFixPrMerge:merged'), 'the first check run is the verify after the merge');
  assert.equal(mocks.seen.reports.length, 1);
  assert.deepEqual(
    { sha: mocks.seen.reports[0].sha, results: mocks.seen.reports[0].results, noPreview: mocks.seen.reports[0].noPreview },
    { sha: 'head-sha-1', results: null, noPreview: true },
  );
  assert.equal(state.previewResult, 'unmeasured: Vercel built no preview of this commit.');
  assert.equal(state.previewSha, 'head-sha-1');
  assert.equal(result.outcome, 'resolved');
});

test('the preview test: a build that failed is unmeasured with the reason, not a failed fix', async () => {
  const mocks = lifecycle({ merge: mergedAtOnce, deploys: liveAtOnce, previewFail: 'PreviewFailed' });
  let state!: FindingState;
  const result = await withWorkers(mocks, async () => {
    const handle = await startApproved('preview-build-failed');
    const done = await skipResult(env, handle);
    state = await finalState(handle);
    return done;
  });
  assert.match(state.previewResult ?? '', /^unmeasured: .*ended failure/);
  assert.equal(mocks.seen.reports[0].results, null);
  assert.equal(result.outcome, 'resolved');
});

test('the preview test: a worker without the bypass secret records the step as unmeasured, and the fix goes on', async () => {
  const mocks = lifecycle({ merge: mergedAtOnce, deploys: liveAtOnce, noBypass: true });
  let state!: FindingState;
  const result = await withWorkers(mocks, async () => {
    const handle = await startApproved('preview-no-bypass');
    const done = await skipResult(env, handle);
    state = await finalState(handle);
    return done;
  });
  assert.match(state.previewResult ?? '', /^unmeasured: The checks did not run on .*VERCEL_AUTOMATION_BYPASS_SECRET is not set/);
  assert.equal(mocks.seen.previewRuns.length, 1, 'a non-retryable failure is tried once');
  assert.equal(mocks.seen.reports[0].results, null);
  assert.equal(mocks.seen.reports[0].sha, 'head-sha-1');
  assert.equal(result.outcome, 'resolved');
});

test('the open-until-verified marker is the exported constant', () => {
  assert.equal(OPEN_UNTIL_VERIFIED_PATCH, 'open-until-verified');
});

test('the verifier cannot reach production or GitHub: its slow phase retries until it can, nobody is told, and the run ends resolved', async () => {
  const mocks = lifecycle({
    merge: { [PR_1]: { openPolls: 0, outcome: merged(PR_1, 'm1') } },
    deploys: [[{ id: 2, sha: 'm1', state: 'success' }]],
  });
  const checks = mocks.findings.runFindingChecks as unknown as (input: RunFindingChecksInput) => Promise<unknown>;
  const readPr = mocks.findings.readFixPr as unknown as (prUrl: string) => Promise<unknown>;
  let checkRuns = 0;
  const prReads: unknown[] = [];
  mocks.findings.readFixPr = async (prUrl: string, options?: { retryAuth?: boolean }) => {
    prReads.push(options);
    if (!options?.retryAuth) throw ApplicationFailure.nonRetryable('GitHub rejected the credential (401).', 'AuthError');
    return readPr(prUrl);
  };
  mocks.findings.runFindingChecks = async (input: RunFindingChecksInput) => {
    if (!input.previewOrigin) {
      checkRuns++;
      if (checkRuns <= 4) throw notYet('https://www.mattpyle.com/scorecard/ answered 503', 'CheckUnavailable');
    }
    return checks(input);
  };
  const result = await withWorkers(mocks, async () => skipResult(env, await startApproved('slow-verify')));

  assert.equal(result.outcome, 'resolved');
  assert.equal(checkRuns, 5);
  assert.deepEqual(prReads, [undefined, { retryAuth: true }], 'the fast read, then the slow one that retries the credential');
  assert.equal(mocks.seen.comments.length, 0, 'nobody is told');
});
