import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Worker } from '@temporalio/worker';
import proto from '@temporalio/proto';
import { workflowBundle } from '../helpers/workflow-bundle.js';


const historyPath = fileURLToPath(
  new URL('../fixtures/histories/phase1b-smoke-test.json', import.meta.url),
);
const buildAuditHistoryPath = fileURLToPath(
  new URL('../fixtures/histories/phase1c-build-audit.json', import.meta.url),
);
const auditSiteHistoryPath = fileURLToPath(
  new URL('../fixtures/histories/stage3-audit-site-fanout.json', import.meta.url),
);
const scorecardHistoryPath = fileURLToPath(
  new URL('../fixtures/histories/scorecard-dry-run.json', import.meta.url),
);

test(
  'the Phase 1b smoke-test history still replays against current workflow code',
  { timeout: 120_000 },
  async () => {
    const history = JSON.parse(await fs.readFile(historyPath, 'utf8'));

    await Worker.runReplayHistory(
      { workflowBundle: await workflowBundle() },
      history,
      'steward-review-phase1b-live-fixture',
    );
  },
);

test(
  'the Phase 1c history — the first run with the build audit in the fan-out — replays',
  { timeout: 120_000 },
  async () => {
    const history = JSON.parse(await fs.readFile(buildAuditHistoryPath, 'utf8'));

    await Worker.runReplayHistory(
      { workflowBundle: await workflowBundle() },
      history,
      'steward-review-hello-world',
    );
  },
);

test(
  'the stage-3 fan-out audit history replays against current workflow code',
  { timeout: 120_000 },
  async () => {
    const history = JSON.parse(await fs.readFile(auditSiteHistoryPath, 'utf8'));

    await Worker.runReplayHistory(
      { workflowBundle: await workflowBundle() },
      history,
      'steward-audit-www.mattpyle.com-deep-fanout1',
    );
  },
);

test(
  'the scorecard dry-run history replays against current workflow code',
  { timeout: 120_000 },
  async () => {
    const history = JSON.parse(await fs.readFile(scorecardHistoryPath, 'utf8'));

    await Worker.runReplayHistory(
      { workflowBundle: await workflowBundle() },
      history,
      'steward-scorecard-2026-08-20T04-31-04-076Z',
    );
  },
);

const findingCliHistoryPath = fileURLToPath(new URL('../fixtures/histories/finding-verdict-cli.json', import.meta.url));
const findingFileHistoryPath = fileURLToPath(new URL('../fixtures/histories/finding-verdict-file.json', import.meta.url));

test('a verdict-only finding history with a CLI approve replays against current workflow code', { timeout: 120_000 }, async () => {
  const history = JSON.parse(await fs.readFile(findingCliHistoryPath, 'utf8'));
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'finding/mattpyle-com/content-perfect-score-labelled-fail--scorecard',
  );
});

test('a verdict-only finding history with a file reject replays against current workflow code', { timeout: 120_000 }, async () => {
  const history = JSON.parse(await fs.readFile(findingFileHistoryPath, 'utf8'));
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'finding/mattpyle-com/direction-no-dark-mode--sitewide',
  );
});

const fixFindingHistoryPath = fileURLToPath(new URL('../fixtures/histories/fix-finding-pr.bin', import.meta.url));

test('a fix child recorded before the preview test replays down its five steps', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(fixFindingHistoryPath));
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'fix/mattpyle-com/content-perfect-score-labelled-fail--scorecard',
  );
});

const fixFindingPreviewHistoryPath = fileURLToPath(new URL('../fixtures/histories/fix-finding-preview.bin', import.meta.url));

test('a fix child recorded before the diff review replays without it', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(fixFindingPreviewHistoryPath));
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'fix/mattpyle-com/content-perfect-score-labelled-fail--scorecard',
  );
});

const findingChildHistoryPath = fileURLToPath(new URL('../fixtures/histories/finding-child-fix-returned.bin', import.meta.url));

test('a lifecycle run whose first fix was a child replays that attempt as a child', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(findingChildHistoryPath));
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'finding/mattpyle-com/content-perfect-score-labelled-fail--scorecard',
  );
});

const findingVerifyHeavyHistoryPath = fileURLToPath(
  new URL('../fixtures/histories/finding-verify-child-heavy.bin', import.meta.url),
);

test('a lifecycle run that started its verify child on steward-heavy replays that start', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(findingVerifyHeavyHistoryPath));
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'finding/mattpyle-com/content-perfect-score-labelled-fail--scorecard',
  );
});

const verifyBlocklessHistoryPath = fileURLToPath(new URL('../fixtures/histories/verify-finding-blockless.bin', import.meta.url));
const findingUnverifiableHistoryPath = fileURLToPath(
  new URL('../fixtures/histories/finding-verify-unverifiable.bin', import.meta.url),
);

test('a blockless verify recorded before decision 30 replays to its unverifiable ending', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(verifyBlocklessHistoryPath));
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'verify/mattpyle-com/content-perfect-score-labelled-fail--scorecard/2026-10-13T041233Z',
  );
});

test('a lifecycle run whose child ended unverifiable still replays to that ending', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(findingUnverifiableHistoryPath));
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'finding/mattpyle-com/content-perfect-score-labelled-fail--scorecard',
  );
});

const findingOpportunityAttemptHistoryPath = fileURLToPath(
  new URL('../fixtures/histories/finding-opportunity-auto-fix-attempt.bin', import.meta.url),
);

test('an opportunity that made its automatic fix attempt before waitsForPerson replays that attempt', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(findingOpportunityAttemptHistoryPath));
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'finding/mattpyle-com/opportunity-park-example--steward',
  );
});

const scorecardPerformanceHistoryPath = fileURLToPath(
  new URL('../fixtures/histories/scorecard-performance-recheck-pre.bin', import.meta.url),
);
const scorecardMixedHistoryPath = fileURLToPath(
  new URL('../fixtures/histories/scorecard-mixed-lighthouse-pre.bin', import.meta.url),
);

test('a scorecard run recorded before the Performance re-check replays without it', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(scorecardPerformanceHistoryPath));
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'steward-scorecard-fixture-perf',
  );
});

test('a scorecard run recorded before the mixed-Lighthouse refusal replays down its publish leg', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(scorecardMixedHistoryPath));
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'steward-scorecard-fixture-mixed',
  );
});

const scorecardPublishHistoryPath = fileURLToPath(
  new URL('../fixtures/histories/scorecard-publish-pre-merge.bin', import.meta.url),
);

test('a scorecard run that published before the merge leg replays with no merge after it', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(scorecardPublishHistoryPath));
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'steward-scorecard-fixture-publish',
  );
});

const findingPrClosedBeforeDispatchPath = fileURLToPath(
  new URL('../fixtures/histories/finding-pr-closed-before-dispatch.bin', import.meta.url),
);

test('a lifecycle run whose PR closed before the dispatcher replays that attempt without a slot', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(findingPrClosedBeforeDispatchPath));
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'finding/mattpyle-com/content-perfect-score-labelled-fail--scorecard',
  );
});

const findingPrClosedBeforePreviewTestPath = fileURLToPath(
  new URL('../fixtures/histories/finding-pr-closed-before-preview-test.bin', import.meta.url),
);

test('a lifecycle run whose PR closed before the preview test replays that attempt without it', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(findingPrClosedBeforePreviewTestPath));
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'finding/mattpyle-com/content-post-describes-removed-filter-pills--writing-accessibility-and-ai',
  );
});

const findingPreviewPassedBeforeRetestPath = fileURLToPath(
  new URL('../fixtures/histories/finding-preview-passed-before-retest.bin', import.meta.url),
);

test('a lifecycle run that passed its preview test before the retest replays its merge wait unchanged', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(findingPreviewPassedBeforeRetestPath));
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'finding/mattpyle-com/agent-readiness-retest-fixture--webmcp-index-json',
  );
});

const findingPushedRetestPrePath = fileURLToPath(
  new URL('../fixtures/histories/finding-pushed-retest-pre.bin', import.meta.url),
);

test('a lifecycle run with a pushed retest, recorded before the fix log entry step, replays', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(findingPushedRetestPrePath));
  await Worker.runReplayHistory({ workflowBundle: await workflowBundle() }, history, 'finding/mattpyle-com/pushed-retest-fixture');
});

const findingApprovedBeforeVerdictMeasurePath = fileURLToPath(
  new URL('../fixtures/histories/finding-approved-before-verdict-measure.bin', import.meta.url),
);

test('a lifecycle run approved before the measurement at the verdict replays straight to its auto-fix read', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(findingApprovedBeforeVerdictMeasurePath));
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'finding/mattpyle-com/agent-readiness-verdict-measure-fixture--llms-txt',
  );
});

const findingParkedBeforeVerdictUpdatePath = fileURLToPath(
  new URL('../fixtures/histories/finding-parked-before-verdict-update.bin', import.meta.url),
);

test('a lifecycle run parked and approved before the verdict Update replays with the handler added', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(findingParkedBeforeVerdictUpdatePath));
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'finding/mattpyle-com/agent-readiness-verdict-update-fixture--llms-txt',
  );
});

const findingWaitsForPersonParkedPath = fileURLToPath(
  new URL('../fixtures/histories/finding-waits-for-person-parked-pre.bin', import.meta.url),
);

test('a lifecycle run parked by waitsForPerson before settings were read at use replays its park and its signalled attempt', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(findingWaitsForPersonParkedPath));
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'finding/mattpyle-com/opportunity-waits-for-person-fixture--steward',
  );
});

const findingSettingsAtUsePath = fileURLToPath(
  new URL('../fixtures/histories/finding-settings-at-use.bin', import.meta.url),
);

test('a lifecycle run that read its settings at use replays its park, its daily re-read and its attempt', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(findingSettingsAtUsePath));
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'finding/mattpyle-com/opportunity-settings-at-use-fixture--steward',
  );
});

const findingParkedWithIssuePath = fileURLToPath(
  new URL('../fixtures/histories/finding-parked-with-issue-pre.bin', import.meta.url),
);

test('a lifecycle run parked with an issue before the daily read replays its plain wait for fix', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(findingParkedWithIssuePath));
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'finding/mattpyle-com/defect-parked-with-issue-fixture--steward',
  );
});

const findingParkedIssueRereadPath = fileURLToPath(
  new URL('../fixtures/histories/finding-parked-issue-reread.bin', import.meta.url),
);

test('a lifecycle run parked with an issue replays its daily read and its close', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(findingParkedIssueRereadPath));
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'finding/mattpyle-com/defect-parked-issue-reread-fixture--steward',
  );
});

const findingPrBoundParkedPath = fileURLToPath(new URL('../fixtures/histories/finding-pr-bound-parked-pre.bin', import.meta.url));

test('a lifecycle run whose PR wait ran out before the look replays its park and a person\'s fix', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(findingPrBoundParkedPath));
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'finding/mattpyle-com/defect-pr-bound-parked-fixture--steward',
  );
});

const findingPrBoundReopenPath = fileURLToPath(new URL('../fixtures/histories/finding-pr-bound-reopen.bin', import.meta.url));

test('a lifecycle run replays its look at the PR bound, the issue opened again and a late PR from the first issue', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(findingPrBoundReopenPath));
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'finding/mattpyle-com/defect-pr-bound-reopen-fixture--steward',
  );
});

const dispatchGrantAfterReleasePath = fileURLToPath(
  new URL('../fixtures/histories/fix-dispatch-grant-after-release.bin', import.meta.url),
);

test('a dispatcher that granted a waiter after the holder released replays that grant', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(dispatchGrantAfterReleasePath));
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'dispatch/seq-site',
  );
});

const reviewPublishVerifyPath = fileURLToPath(
  new URL('../fixtures/histories/review-post-publish-verify.bin', import.meta.url),
);

test('a review approved with publish replays publishPost and the deploy verification', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(reviewPublishVerifyPath));
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'wf-publish-fixture',
  );
});

const scorecardNightlyMergedPath = fileURLToPath(
  new URL('../fixtures/histories/scorecard-nightly-merged-pre.bin', import.meta.url),
);
const scorecardNightlyNoopPath = fileURLToPath(
  new URL('../fixtures/histories/scorecard-nightly-noop-pre.bin', import.meta.url),
);
const scorecardUnhealthyMergedPath = fileURLToPath(
  new URL('../fixtures/histories/scorecard-unhealthy-merged-pre.bin', import.meta.url),
);

test('a scheduled scorecard run that archived separately and merged replays through the merge leg', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(scorecardNightlyMergedPath));
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'steward-scorecard-fixture-nightly-merged',
  );
});

test('a scheduled scorecard run that was a no-op replays with no publish', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(scorecardNightlyNoopPath));
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'steward-scorecard-fixture-nightly-noop',
  );
});

test('a scorecard run with a failed page that merged replays through the merge leg', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(scorecardUnhealthyMergedPath));
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'steward-scorecard-fixture-unhealthy-merged',
  );
});

const verifyChecksPreHeartbeatPath = fileURLToPath(
  new URL('../fixtures/histories/verify-finding-checks-pre-heartbeat.bin', import.meta.url),
);
const recheckPreHeartbeatPath = fileURLToPath(new URL('../fixtures/histories/recheck-findings-pre-heartbeat.bin', import.meta.url));

test('a verify that ran its checks before the heartbeat timeout replays with it', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(verifyChecksPreHeartbeatPath));
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'verify/mattpyle-com/content-perfect-score-labelled-fail--scorecard/2026-10-13T041233Z-0',
  );
});

test('a recheck that ran its checks before the heartbeat timeout replays with it', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(recheckPreHeartbeatPath));
  await Worker.runReplayHistory({ workflowBundle: await workflowBundle() }, history, 'recheck/temporal-io/test');
});

const recheckOwnerByIdPath = fileURLToPath(new URL('../fixtures/histories/recheck-findings-owner-by-id.bin', import.meta.url));

test('a recheck that asks for each run by ID replays with its marker', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(recheckOwnerByIdPath));
  await Worker.runReplayHistory({ workflowBundle: await workflowBundle() }, history, 'recheck/temporal-io/test');
});

const preOpenUntilVerified = [
  { ending: 'reopened', file: 'finding-reopened-pre.bin' },
  { ending: 'verify-failed', file: 'finding-verify-failed-pre.bin' },
  { ending: 'merge-timeout', file: 'finding-merge-timeout-pre.bin' },
  { ending: 'deploy-timeout', file: 'finding-deploy-timeout-pre.bin' },
].map(({ ending, file }) => ({
  ending,
  path: fileURLToPath(new URL(`../fixtures/histories/${file}`, import.meta.url)),
}));

for (const { ending, path } of preOpenUntilVerified) {
  test(`a lifecycle run that ended ${ending} before STW-653 still replays to that ending`, { timeout: 120_000 }, async () => {
    const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(path));
    await Worker.runReplayHistory(
      { workflowBundle: await workflowBundle() },
      history,
      'finding/mattpyle-com/content-perfect-score-labelled-fail--scorecard',
    );
  });
}

const openUntilVerified = [
  { file: 'finding-park-resume-resolved.bin', id: 'finding/mattpyle-com/lifecycle-reopened', what: 'a run parked at verify, resumed twice and resolved' },
  { file: 'finding-park-request-fix.bin', id: 'finding/mattpyle-com/lifecycle-broken', what: 'a run parked on a broken check that took a second attempt' },
  { file: 'finding-merge-rewait.bin', id: 'finding/mattpyle-com/lifecycle-merge-timeout', what: 'a run waiting on its merge past 30 days' },
  { file: 'verify-finding-slow-phase.bin', id: 'verify/mattpyle-com/content-perfect-score-labelled-fail--scorecard/slow', what: 'a verify child that took its slow phase' },
];

for (const { file, id, what } of openUntilVerified) {
  test(`${what} replays`, { timeout: 120_000 }, async () => {
    const history = proto.temporal.api.history.v1.History.decode(
      await fs.readFile(fileURLToPath(new URL(`../fixtures/histories/${file}`, import.meta.url))),
    );
    await Worker.runReplayHistory({ workflowBundle: await workflowBundle() }, history, id);
  });
}

test('a lifecycle run that FAILED on its returned write before STW-653 still replays to that failure', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(
    await fs.readFile(fileURLToPath(new URL('../fixtures/histories/finding-returned-failed-pre.bin', import.meta.url))),
  );
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'finding/mattpyle-com/content-perfect-score-labelled-fail--scorecard',
  );
});

test('a run started with its verdict on a site that stops at the verdict replays to its end', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(
    await fs.readFile(fileURLToPath(new URL('../fixtures/histories/finding-watch-stop-pre.bin', import.meta.url))),
  );
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'finding/temporal-io/watch-fixture--sitewide',
  );
});

test('a run watching production replays to its pending watch', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(
    await fs.readFile(fileURLToPath(new URL('../fixtures/histories/finding-watching.bin', import.meta.url))),
  );
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'finding/temporal-io/watch-fixture-watching--sitewide',
  );
});

test('a run its own watch resolved replays to resolved', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(
    await fs.readFile(fileURLToPath(new URL('../fixtures/histories/finding-watch-resolved.bin', import.meta.url))),
  );
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'finding/temporal-io/watch-fixture-resolved--sitewide',
  );
});

for (const [name, file, key] of [
  ['a watch issued again after measure-now replays to its second watch', 'finding-watch-measure-now.bin', 'watch-fixture-measure-now--sitewide'],
  ['a rejection written while it watches replays to rejected', 'finding-watch-rejected.bin', 'watch-fixture-rejected--sitewide'],
  ['a rejection that ties with a watch result replays to the result', 'finding-watch-reject-loses.bin', 'watch-fixture-reject-loses--sitewide'],
  ['a watch that answers decided replays to closed', 'finding-watch-decided.bin', 'watch-fixture-decided--sitewide'],
  ['a watch issued again at its 30-day bound replays to its second watch', 'finding-watch-bound.bin', 'watch-fixture-bound--sitewide'],
] as const) {
  test(name, { timeout: 120_000 }, async () => {
    const history = proto.temporal.api.history.v1.History.decode(
      await fs.readFile(fileURLToPath(new URL(`../fixtures/histories/${file}`, import.meta.url))),
    );
    await Worker.runReplayHistory({ workflowBundle: await workflowBundle() }, history, `finding/temporal-io/${key}`);
  });
}

test("a look accepted while it watches replays to resolved", { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(
    await fs.readFile(fileURLToPath(new URL('../fixtures/histories/finding-watch-look.bin', import.meta.url))),
  );
  await Worker.runReplayHistory({ workflowBundle: await workflowBundle() }, history, 'finding/temporal-io/watch-fixture-look--sitewide');
});

const recheckWatchPrePath = fileURLToPath(new URL('../fixtures/histories/recheck-findings-watch-pre.bin', import.meta.url));

test('a recheck recorded before it read a watch replays with it', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(recheckWatchPrePath));
  await Worker.runReplayHistory({ workflowBundle: await workflowBundle() }, history, 'recheck/temporal-io/test');
});

const recheckWatchingPath = fileURLToPath(new URL('../fixtures/histories/recheck-findings-watching.bin', import.meta.url));

test('a recheck of a watch site replays with the watch reads', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(recheckWatchingPath));
  await Worker.runReplayHistory({ workflowBundle: await workflowBundle() }, history, 'recheck/temporal-io/test');
});

test('a run whose writes ran out of retries replays to its next fix wait', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(
    await fs.readFile(fileURLToPath(new URL('../fixtures/histories/finding-writes-exhausted-pre.bin', import.meta.url))),
  );
  await Worker.runReplayHistory({ workflowBundle: await workflowBundle() }, history, 'finding/mattpyle-com/writes-exhausted-fixture');
});

test('a run whose gate verdict write failed replays to its failure', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(
    await fs.readFile(fileURLToPath(new URL('../fixtures/histories/finding-verdict-write-failed-pre.bin', import.meta.url))),
  );
  await Worker.runReplayHistory({ workflowBundle: await workflowBundle() }, history, 'finding/mattpyle-com/gate-park-fixture-pre');
});

test('a run parked at its verdict write replays through its resume', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(
    await fs.readFile(fileURLToPath(new URL('../fixtures/histories/finding-verdict-parked.bin', import.meta.url))),
  );
  await Worker.runReplayHistory({ workflowBundle: await workflowBundle() }, history, 'finding/mattpyle-com/gate-park-fixture-verdict-parked');
});

test('a run parked at its settings read replays through its resume', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(
    await fs.readFile(fileURLToPath(new URL('../fixtures/histories/finding-settings-parked.bin', import.meta.url))),
  );
  await Worker.runReplayHistory({ workflowBundle: await workflowBundle() }, history, 'finding/mattpyle-com/gate-park-fixture-settings-parked');
});

const fixAttemptPreBaseCheckHistoryPath = fileURLToPath(
  new URL('../fixtures/histories/fix-attempt-proof-pre-base-check.bin', import.meta.url),
);

test('a proof fix attempt from before the base check replays straight to Work', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(await fs.readFile(fixAttemptPreBaseCheckHistoryPath));
  await Worker.runReplayHistory(
    { workflowBundle: await workflowBundle() },
    history,
    'fix-attempt/mattpyle-com/proof-example--steward/2026-12-05T120000Z',
  );
});

const fixChildFixtures = [
  { file: 'finding-waiting-slot-pre.bin', id: 'finding/mattpyle-com/fixture-waiting-slot--page', what: 'a run waiting for its slot before the fix child' },
  { file: 'finding-await-fix-pr-pending-pre.bin', id: 'finding/mattpyle-com/fixture-await-fix-pr--page', what: 'a run with awaitFixPr pending before the fix child' },
  { file: 'finding-fix-wait-no-issue-pre.bin', id: 'finding/mattpyle-com/fixture-fix-wait-no-issue--page', what: 'a run resting at the fix wait with no issue before the fix child' },
  { file: 'finding-crossing-attempt.bin', id: 'finding/mattpyle-com/fixture-crossing--page', what: 'an Action attempt then a fix child in one run' },
  { file: 'finding-child-attempt-preview.bin', id: 'finding/mattpyle-com/fixture-child-preview--page', what: 'a fix child attempt through the preview test' },
  { file: 'finding-fix-park-request-fix.bin', id: 'finding/mattpyle-com/fixture-fix-park--page', what: 'a fix park and its request-fix' },
];

for (const { file, id, what } of fixChildFixtures) {
  test(`${what} replays`, { timeout: 120_000 }, async () => {
    const history = proto.temporal.api.history.v1.History.decode(
      await fs.readFile(fileURLToPath(new URL(`../fixtures/histories/${file}`, import.meta.url))),
    );
    await Worker.runReplayHistory({ workflowBundle: await workflowBundle() }, history, id);
  });
}

test('the crossing history closes the old Action issue after the slot and before the first child, with the run\'s own issue', async () => {
  const history = proto.temporal.api.history.v1.History.decode(
    await fs.readFile(fileURLToPath(new URL('../fixtures/histories/finding-crossing-attempt.bin', import.meta.url))),
  );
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
  test(`${what} replays`, { timeout: 120_000 }, async () => {
    const history = proto.temporal.api.history.v1.History.decode(
      await fs.readFile(fileURLToPath(new URL(`../fixtures/histories/${file}`, import.meta.url))),
    );
    await Worker.runReplayHistory({ workflowBundle: await workflowBundle() }, history, 'finding/mattpyle-com/synthetic-mp-950');
  });
}

test('a child PR re-cut once after a conflict replays', { timeout: 120_000 }, async () => {
  const history = proto.temporal.api.history.v1.History.decode(
    await fs.readFile(fileURLToPath(new URL('../fixtures/histories/finding-recut-one-pre.bin', import.meta.url))),
  );
  await Worker.runReplayHistory({ workflowBundle: await workflowBundle() }, history, 'finding/mattpyle-com/fixture-recut--page');
});
