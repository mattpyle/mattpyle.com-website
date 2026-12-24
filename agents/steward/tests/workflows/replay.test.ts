import { test } from 'node:test';
import assert from 'node:assert/strict';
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

test('a verdict-only finding history with a file reject replays against current workflow code', async () => {
  await replayFixture('finding-verdict-file.json');
});

test('a scorecard run that skipped Lighthouse on some pages replays against current workflow code', async () => {
  await replayFixture('scorecard-lighthouse-plan.bin');
});

test('a dispatcher that granted a waiter after the holder released replays that grant', async () => {
  await replayFixture('fix-dispatch-grant-after-release.bin');
});

test('a review whose publish failed once and parked replays under the retrying publish options', async () => {
  await replayFixture('review-post-publish-failure-pre.bin');
});

for (const [file, what] of [
  ['review-post-merge-wait.bin', 'a review approved by Update that waits for the merge through three open polls, then publishes'],
  ['review-post-merge-closed.bin', 'a review whose pull request is closed without merging records the rejection'],
] as const) {
  test(`${what} replays`, async () => {
    await replayFixture(file);
  });
}

test('a verify that ran its checks before the heartbeat timeout replays with it', async () => {
  await replayFixture('verify-finding-checks-pre-heartbeat.bin');
});

test('a recheck that asks for each run by ID replays with its marker', async () => {
  await replayFixture('recheck-findings-owner-by-id.bin');
});

const openUntilVerified = [
  { file: 'verify-finding-slow-phase.bin', what: 'a verify child that took its slow phase' },
];

for (const { file, what } of openUntilVerified) {
  test(`${what} replays`, async () => {
    await replayFixture(file);
  });
}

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

test('a recheck of a watch site replays with the watch reads', async () => {
  await replayFixture('recheck-findings-watching.bin');
});

test('a run parked at its verdict write replays through its resume', async () => {
  await replayFixture('finding-verdict-parked.bin');
});

test('a run parked at its settings read replays through its resume', async () => {
  await replayFixture('finding-settings-parked.bin');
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
];

for (const { file, what } of fixLockReplays) {
  test(what, async () => {
    await replayFixture(file);
  });
}

const fixChildFixtures = [
  { file: 'finding-waiting-slot-pre.bin', what: 'a run waiting for its slot before the fix child' },
  { file: 'finding-child-attempt-preview.bin', what: 'a fix child attempt through the preview test' },
  { file: 'finding-fix-park-close-crossing.bin', what: 'a fix park from before the notice close, left after it: the marker answers true and the notice closes' },
  { file: 'finding-request-fix-waiting-fix-pre.bin', what: 'a request-fix taken at waiting-fix on a first attempt, from before the early wait' },
  { file: 'finding-request-fix-early.bin', what: 'a request-fix accepted during the verdict write that waits to waiting-fix and starts the child' },
];

for (const { file, what } of fixChildFixtures) {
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
  { file: 'fix-attempt-base-check.bin', what: 'a fix attempt whose base check went red twice and then green' },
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
