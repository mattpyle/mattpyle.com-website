import { test } from 'node:test';
import assert from 'node:assert/strict';
import proto from '@temporalio/proto';
import { loadHistory } from '../../scripts/fixture-table.js';
import { SharedReplay, replayFixture } from '../helpers/shared-replay.js';

test('the Phase 1b smoke-test history still replays against current workflow code', async () => {
  await replayFixture('phase1b-smoke-test.json');
});

test('the Phase 1c history — the first run with the build audit in the fan-out — replays', async () => {
  await replayFixture('phase1c-build-audit.json');
});

test('the stage-3 fan-out audit history replays against current workflow code', async () => {
  await replayFixture('stage3-audit-site-fanout.json');
});

test('the scorecard dry-run history replays against current workflow code', async () => {
  await replayFixture('scorecard-dry-run.json');
});

test('a verdict-only finding history with a CLI approve replays against current workflow code', async () => {
  await replayFixture('finding-verdict-cli.json');
});

test('a verdict-only finding history with a file reject replays against current workflow code', async () => {
  await replayFixture('finding-verdict-file.json');
});

test('a fix child recorded before the preview test replays down its five steps', async () => {
  await replayFixture('fix-finding-pr.bin');
});

test('a fix child recorded before the diff review replays without it', async () => {
  await replayFixture('fix-finding-preview.bin');
});

test('a lifecycle run whose first fix was a child replays that attempt as a child', async () => {
  await replayFixture('finding-child-fix-returned.bin');
});

test('a lifecycle run that started its verify child on steward-heavy replays that start', async () => {
  await replayFixture('finding-verify-child-heavy.bin');
});

test('a blockless verify recorded before decision 30 replays to its unverifiable ending', async () => {
  await replayFixture('verify-finding-blockless.bin');
});

test('a lifecycle run whose child ended unverifiable still replays to that ending', async () => {
  await replayFixture('finding-verify-unverifiable.bin');
});

test('an opportunity that made its automatic fix attempt before waitsForPerson replays that attempt', async () => {
  await replayFixture('finding-opportunity-auto-fix-attempt.bin');
});

test('a scorecard run recorded before the Performance re-check replays without it', async () => {
  await replayFixture('scorecard-performance-recheck-pre.bin');
});

test('a scorecard run recorded before the mixed-Lighthouse refusal replays down its publish leg', async () => {
  await replayFixture('scorecard-mixed-lighthouse-pre.bin');
});

test('a scorecard run that skipped Lighthouse on some pages replays against current workflow code', async () => {
  await replayFixture('scorecard-lighthouse-plan.bin');
});

test('a scorecard run that published before the merge leg replays with no merge after it', async () => {
  await replayFixture('scorecard-publish-pre-merge.bin');
});

test('a lifecycle run whose PR closed before the dispatcher replays that attempt without a slot', async () => {
  await replayFixture('finding-pr-closed-before-dispatch.bin');
});

test('a lifecycle run whose PR closed before the preview test replays that attempt without it', async () => {
  await replayFixture('finding-pr-closed-before-preview-test.bin');
});

test('a lifecycle run that passed its preview test before the retest replays its merge wait unchanged', async () => {
  await replayFixture('finding-preview-passed-before-retest.bin');
});

test('a lifecycle run with a pushed retest, recorded before the fix log entry step, replays', async () => {
  await replayFixture('finding-pushed-retest-pre.bin');
});

test('a lifecycle run approved before the measurement at the verdict replays straight to its auto-fix read', async () => {
  await replayFixture('finding-approved-before-verdict-measure.bin');
});

test('a lifecycle run parked and approved before the verdict Update replays with the handler added', async () => {
  await replayFixture('finding-parked-before-verdict-update.bin');
});

test('a lifecycle run parked by waitsForPerson before settings were read at use replays its park and its signalled attempt', async () => {
  await replayFixture('finding-waits-for-person-parked-pre.bin');
});

test('a lifecycle run that read its settings at use replays its park, its daily re-read and its attempt', async () => {
  await replayFixture('finding-settings-at-use.bin');
});

test('a lifecycle run parked with an issue before the daily read replays its plain wait for fix', async () => {
  await replayFixture('finding-parked-with-issue-pre.bin');
});

test('a lifecycle run parked with an issue replays its daily read and its close', async () => {
  await replayFixture('finding-parked-issue-reread.bin');
});

test('a lifecycle run whose PR wait ran out before the look replays its park and a person\'s fix', async () => {
  await replayFixture('finding-pr-bound-parked-pre.bin');
});

test('a lifecycle run replays its look at the PR bound, the issue opened again and a late PR from the first issue', async () => {
  await replayFixture('finding-pr-bound-reopen.bin');
});

test('a dispatcher that granted a waiter after the holder released replays that grant', async () => {
  await replayFixture('fix-dispatch-grant-after-release.bin');
});

test('a review approved with publish replays publishPost and the deploy verification', async () => {
  await replayFixture('review-post-publish-verify.bin');
});

test('a review whose publish failed once and parked replays under the retrying publish options', async () => {
  await replayFixture('review-post-publish-failure-pre.bin');
});

for (const [file, what] of [
  ['review-post-merge-park-pre.bin', 'a review parked after ten verifications and resumed by a second approve, from before the merge wait'],
  ['review-post-merge-wait.bin', 'a review approved by Update that waits for the merge through three open polls, then publishes'],
  ['review-post-merge-closed.bin', 'a review whose pull request is closed without merging records the rejection'],
  ['review-post-merge-resume-crossing.bin', 'a review parked by the old code and resumed by an Update on the new code'],
] as const) {
  test(`${what} replays`, async () => {
    await replayFixture(file);
  });
}

test('a scheduled scorecard run that archived separately and merged replays through the merge leg', async () => {
  await replayFixture('scorecard-nightly-merged-pre.bin');
});

test('a scheduled scorecard run that was a no-op replays with no publish', async () => {
  await replayFixture('scorecard-nightly-noop-pre.bin');
});

test('a scorecard run with a failed page that merged replays through the merge leg', async () => {
  await replayFixture('scorecard-unhealthy-merged-pre.bin');
});

test('a verify that ran its checks before the heartbeat timeout replays with it', async () => {
  await replayFixture('verify-finding-checks-pre-heartbeat.bin');
});

test('a recheck that ran its checks before the heartbeat timeout replays with it', async () => {
  await replayFixture('recheck-findings-pre-heartbeat.bin');
});

test('a recheck that asks for each run by ID replays with its marker', async () => {
  await replayFixture('recheck-findings-owner-by-id.bin');
});

const preOpenUntilVerified = [
  { ending: 'reopened', file: 'finding-reopened-pre.bin' },
  { ending: 'verify-failed', file: 'finding-verify-failed-pre.bin' },
  { ending: 'merge-timeout', file: 'finding-merge-timeout-pre.bin' },
  { ending: 'deploy-timeout', file: 'finding-deploy-timeout-pre.bin' },
];

for (const { ending, file } of preOpenUntilVerified) {
  test(`a lifecycle run that ended ${ending} before STW-653 still replays to that ending`, async () => {
    await replayFixture(file);
  });
}

const openUntilVerified = [
  { file: 'finding-park-resume-resolved.bin', what: 'a run parked at verify, resumed twice and resolved' },
  { file: 'finding-park-request-fix.bin', what: 'a run parked on a broken check that took a second attempt' },
  { file: 'finding-merge-rewait.bin', what: 'a run waiting on its merge past 30 days' },
  { file: 'verify-finding-slow-phase.bin', what: 'a verify child that took its slow phase' },
];

for (const { file, what } of openUntilVerified) {
  test(`${what} replays`, async () => {
    await replayFixture(file);
  });
}

test('a lifecycle run that FAILED on its returned write before STW-653 still replays to that failure', async () => {
  await replayFixture('finding-returned-failed-pre.bin');
});

test('a run started with its verdict on a site that stops at the verdict replays to its end', async () => {
  await replayFixture('finding-watch-stop-pre.bin');
});

test('a run watching production replays to its pending watch', async () => {
  await replayFixture('finding-watching.bin');
});

test('a run its own watch resolved replays to resolved', async () => {
  await replayFixture('finding-watch-resolved.bin');
});

for (const [name, file] of [
  ['a watch issued again after measure-now replays to its second watch', 'finding-watch-measure-now.bin'],
  ['a rejection written while it watches replays to rejected', 'finding-watch-rejected.bin'],
  ['a rejection that ties with a watch result replays to the result', 'finding-watch-reject-loses.bin'],
  ['a watch that answers decided replays to closed', 'finding-watch-decided.bin'],
  ['a watch issued again at its 30-day bound replays to its second watch', 'finding-watch-bound.bin'],
] as const) {
  test(name, async () => {
    await replayFixture(file);
  });
}

test("a look accepted while it watches replays to resolved", async () => {
  await replayFixture('finding-watch-look.bin');
});

test('a recheck recorded before it read a watch replays with it', async () => {
  await replayFixture('recheck-findings-watch-pre.bin');
});

test('a recheck of a watch site replays with the watch reads', async () => {
  await replayFixture('recheck-findings-watching.bin');
});

test('a run whose writes ran out of retries replays to its next fix wait', async () => {
  await replayFixture('finding-writes-exhausted-pre.bin');
});

test('a run whose gate verdict write failed replays to its failure', async () => {
  await replayFixture('finding-verdict-write-failed-pre.bin');
});

test('a run parked at its verdict write replays through its resume', async () => {
  await replayFixture('finding-verdict-parked.bin');
});

test('a run parked at its settings read replays through its resume', async () => {
  await replayFixture('finding-settings-parked.bin');
});

test('a proof fix attempt from before the base check replays straight to Work', async () => {
  await replayFixture('fix-attempt-proof-pre-base-check.bin');
});

const threeCheckFixtures = ['fix-attempt-base-check.bin', 'finding-child-attempt-preview.bin'];

for (const file of threeCheckFixtures) {
  test(`${file} replays when each Work result in it holds the three checks of a change under agents/steward/`, async () => {
    const history = loadHistory(file);
    const checks = ['npm test', 'npm run check', 'npm run check:steward'].map((command) => ({ command, exitCode: 0, durationMs: 1, timedOut: false }));
    let rewritten = 0;
    for (const event of history.events ?? []) {
      const completed = event.activityTaskCompletedEventAttributes ?? event.childWorkflowExecutionCompletedEventAttributes;
      const payload = completed?.result?.payloads?.[0];
      if (!payload?.data) continue;
      const result = JSON.parse(Buffer.from(payload.data).toString('utf8'));
      const work = result?.work ?? result;
      if (!Array.isArray(work?.checks) || !work.outcome) continue;
      work.checks = checks;
      payload.data = Buffer.from(JSON.stringify(result));
      rewritten += 1;
    }
    assert.ok(rewritten > 0, `${file} records a Work result`);
    await replayFixture(file, history);
  });
}

const fixLockReplays = [
  { file: 'fix-attempt-recut-before-pr.bin', what: 'a fix attempt that cut again before any pull request replays its second base check and Work' },
  { file: 'fix-dispatch-widen.bin', what: 'a dispatcher whose holder widened its slot holds a later waiter until the release' },
  { file: 'finding-child-started-pre.bin', what: 'a finding run with its fix child started, from before the slot widen, replays to the child' },
  { file: 'finding-slot-widen-crossing.bin', what: 'a finding run whose child ended after the deploy widens its slot once, then writes the fix' },
  { file: 'finding-slot-widen-recut-crossing.bin', what: 'a finding run re-cut across the deploy replays attempt one without the widen and records it on attempt two' },
];

for (const { file, what } of fixLockReplays) {
  test(what, async () => {
    await replayFixture(file);
  });
}

const fixChildFixtures = [
  { file: 'finding-waiting-slot-pre.bin', what: 'a run waiting for its slot before the fix child' },
  { file: 'finding-await-fix-pr-pending-pre.bin', what: 'a run with awaitFixPr pending before the fix child' },
  { file: 'finding-fix-wait-no-issue-pre.bin', what: 'a run resting at the fix wait with no issue before the fix child' },
  { file: 'finding-crossing-attempt.bin', what: 'an Action attempt then a fix child in one run' },
  { file: 'finding-child-attempt-preview.bin', what: 'a fix child attempt through the preview test' },
  { file: 'finding-fix-park-request-fix.bin', what: 'a fix park and its request-fix' },
  { file: 'finding-fix-park-close-crossing.bin', what: 'a fix park from before the notice close, left after it: the marker answers true and the notice closes' },
  { file: 'finding-request-fix-waiting-fix-pre.bin', what: 'a request-fix taken at waiting-fix on a first attempt, from before the early wait' },
  { file: 'finding-request-fix-early.bin', what: 'a request-fix accepted during the verdict write that waits to waiting-fix and starts the child' },
];

for (const { file, what } of fixChildFixtures) {
  test(`${what} replays`, async () => {
    await replayFixture(file);
  });
}

test('the crossing history closes the old Action issue after the slot and before the first child, with the run\'s own issue', async () => {
  const history = loadHistory('finding-crossing-attempt.bin');
  const events = history.events ?? [];
  const E = proto.temporal.api.enums.v1.EventType;
  const scheduled = (name: string) =>
    events.findIndex((e) => e.eventType === E.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED && e.activityTaskScheduledEventAttributes?.activityType?.name === name);
  const lastScheduled = (name: string) =>
    events.findLastIndex((e) => e.eventType === E.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED && e.activityTaskScheduledEventAttributes?.activityType?.name === name);
  const close = scheduled('closeFixIssue');
  const child = events.findIndex((e) => e.eventType === E.EVENT_TYPE_START_CHILD_WORKFLOW_EXECUTION_INITIATED);
  assert.ok(close > 0, 'closeFixIssue is scheduled');
  assert.ok(lastScheduled('requestFixSlot') < close, 'after the slot');
  assert.ok(close < child, 'before the child');
  assert.equal(scheduled('openFixIssue') < close, true, 'attempt 1 opened the issue on the old code');
  const payload = events[close]!.activityTaskScheduledEventAttributes?.input?.payloads?.[0]?.data;
  const closeInput = JSON.parse(Buffer.from(payload as Uint8Array).toString('utf8')) as { issueUrl: string };
  assert.equal(closeInput.issueUrl, 'https://github.com/mattpyle/mattpyle.com-website/issues/101');
  assert.equal(events[child]!.startChildWorkflowExecutionInitiatedEventAttributes?.workflowType?.name, 'fixAttemptWorkflow');
  assert.equal(
    events[child]!.startChildWorkflowExecutionInitiatedEventAttributes?.parentClosePolicy,
    proto.temporal.api.enums.v1.ParentClosePolicy.PARENT_CLOSE_POLICY_REQUEST_CANCEL,
  );
});

const noConfirmFixtures = [
  { file: 'finding-fix-log-confirm-merged-pre.bin', what: 'a merged fix log confirmation' },
  { file: 'finding-fix-log-confirm-polling-pre.bin', what: 'a run inside the confirmation poll loop' },
  { file: 'finding-fix-log-confirm-second-verify-pre.bin', what: 'a reopened run that confirmed at two verifies' },
  { file: 'finding-fix-log-confirm-crossing.bin', what: 'a reopened run that crossed to the no-confirmation code' },
];

for (const { file, what } of noConfirmFixtures) {
  test(`${what} replays`, async () => {
    await replayFixture(file);
  });
}

test('a child PR re-cut once after a conflict replays', async () => {
  await replayFixture('finding-recut-one-pre.bin');
});

test('a child PR whose merge wait, scheduled with the old input, answered red and was closed and re-cut replays', async () => {
  await replayFixture('finding-red-recut.bin');
});

const markerBranchFixtures = [
  { file: 'finding-recut-cap-park.bin', what: 'a child PR closed at its third conflict and parked at the cap' },
  { file: 'fix-attempt-base-check.bin', what: 'a fix attempt whose base check went red twice and then green' },
  { file: 'fix-finding-diff-review.bin', what: 'a frozen fixer run that reviewed its diff' },
  { file: 'scorecard-mixed-lighthouse.bin', what: 'a scorecard run refused for two Lighthouse versions' },
  { file: 'scorecard-performance-recheck.bin', what: 'a scorecard run that sampled a low Performance page three times' },
  { file: 'scorecard-nightly-publish.bin', what: 'a nightly scorecard run that published and merged two files' },
  { file: 'scorecard-hold-unhealthy.bin', what: 'a scorecard run with a failed page that held its pull request' },
  { file: 'verify-finding-blockless-confirm.bin', what: 'a blockless verify confirmed by its deploy' },
];

for (const { file, what } of markerBranchFixtures) {
  test(`${what} replays`, async () => {
    await replayFixture(file);
  });
}

const sdkFixtures = [
  { file: 'audit-site-sdk-1-28.bin', what: 'a deep audit recorded on SDK 1.28.0' },
  { file: 'finding-sdk-1-28.bin', what: 'a finding run to resolved recorded on SDK 1.28.0' },
];

for (const { file, what } of sdkFixtures) {
  test(`${what} replays`, async () => {
    await replayFixture(file);
  });
}

const reviewFixtures = [
  { file: 'finding-review-wait-checks-pre.bin', what: 'a run in its merge wait with checks, from before the review, replays with no review' },
  { file: 'finding-review-wait-nochecks-pre.bin', what: 'a run in its merge wait without checks, from before the review, replays with no review' },
  { file: 'finding-review-read-true-pre.bin', what: 'a run without the marker whose settings said review replays today\'s path: the marker answers false' },
];

for (const { file, what } of reviewFixtures) {
  test(what, async () => {
    await replayFixture(file);
  });
}

const sequentialReviewFixtures = [
  { file: 'finding-review-sequential-completed.bin', what: 'a passing fix is held, tested, reviewed, given its entry, marked ready and only then waits for its merge' },
  { file: 'finding-review-sequential-failed.bin', what: 'a failed review still marks the PR ready' },
  { file: 'finding-review-sequential-pushed.bin', what: 'a push at the merge wait is held, tested and reviewed again, with no second entry' },
  { file: 'finding-review-sequential-moved-timeout.bin', what: 'a push during the entry is tested at once, and the preview wait that times out writes no entry and marks the PR ready' },
  { file: 'finding-review-sequential-timeout-nochecks.bin', what: 'a preview wait that times out without checks writes its entry, reviews nothing and marks the PR ready' },
  { file: 'finding-review-sequential-skipped-checks.bin', what: 'a skipped preview with checks runs no check, is reviewed and marked ready' },
  { file: 'finding-review-sequential-skipped-nochecks.bin', what: 'a skipped preview without checks is reviewed and marked ready' },
  { file: 'finding-review-sequential-check-failed.bin', what: 'a failed check is reviewed, writes no entry and is never marked ready' },
  { file: 'finding-review-sequential-cancelled.bin', what: 'a run cancelled during its review marks the PR ready before it ends' },
];

for (const { file, what } of sequentialReviewFixtures) {
  test(what, async () => {
    await replayFixture(file);
  });
}

test('a break in only the second replay of a run fails that replay', async (t) => {
  const own = new SharedReplay();
  t.after(() => own.close());
  for (const file of threeCheckFixtures) {
    await own.replay(file).catch((cause: unknown) => {
      throw new Error(`${file} does not replay unbroken, see its own test`, { cause });
    });
    const broken = loadHistory(file);
    const scheduled = broken.events?.findLast((event) => event.activityTaskScheduledEventAttributes)?.activityTaskScheduledEventAttributes;
    assert.ok(scheduled?.activityType, `${file} schedules an activity`);
    scheduled.activityType.name = 'anActivityTheCodeNeverSchedules';
    await assert.rejects(own.replay(file, broken), /TMPRL1100.*anActivityTheCodeNeverSchedules/s);
    await own.replay(file);
  }
});

test('a history that is not valid fails its own replay, and the next one still replays', async (t) => {
  const own = new SharedReplay();
  t.after(() => own.close());
  const file = 'finding-watch-look.bin';
  const withoutStart = loadHistory(file);
  withoutStart.events?.shift();
  for (const invalid of [{ events: [] }, withoutStart]) {
    await assert.rejects(own.replay(file, invalid), /does not start with a WorkflowExecutionStarted event/);
    await own.replay(file);
  }
});

test('a daily public check that passed both checks replays', async () => {
  await replayFixture('public-check.bin');
});

test('a replay that never answers fails at its limit, and the next one still replays', async (t) => {
  const own = new SharedReplay();
  t.after(() => own.close());
  const file = 'finding-watch-look.bin';
  const startOnly = loadHistory(file);
  startOnly.events?.splice(1);
  await own.replay(file);
  await assert.rejects(own.replay(file, startOnly, 300), /finding-watch-look\.bin gave no answer within 300 ms/);
  await own.replay(file);
});
