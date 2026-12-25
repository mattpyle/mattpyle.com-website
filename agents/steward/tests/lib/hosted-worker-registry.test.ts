import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  HOSTED_ACTIVITY_CONCURRENCY,
  HOSTED_FAST_ACTIVITY_CONCURRENCY,
  HOSTED_FINDINGS_ACTIVITY_CONCURRENCY,
  HOSTED_FINDINGS_CHECKS_ACTIVITY_CONCURRENCY,
  HOSTED_FINDINGS_WATCH_ACTIVITY_CONCURRENCY,
  HOSTED_FIX_ACTIVITY_CONCURRENCY,
  QUEUE_AUDIT,
  QUEUE_AUDIT_FAST,
  QUEUE_FINDINGS,
  QUEUE_FINDINGS_CHECKS,
  QUEUE_FINDINGS_WATCH,
  QUEUE_FIX,
} from '../../src/config.js';
import { hostedRegistry, type findingsActivities } from '../../src/hosted-registry.js';
import * as taskQueues from '../../src/lib/task-queues.js';

function entryFor(taskQueue: string) {
  const entry = hostedRegistry().find((each) => each.taskQueue === taskQueue);
  assert.ok(entry, `the hosted registry has no entry for ${taskQueue}`);
  return entry;
}

const names = (taskQueue: string) => Object.keys(entryFor(taskQueue).activities);

type Registered<List, Name extends keyof List> = Name;
export type UnregisteredStepFailsTheTypeCheck = Registered<
  typeof findingsActivities,
  // @ts-expect-error buildAndAuditDraft is a real activity that steward-findings does not serve
  'buildAndAuditDraft'
>;

test('no queue has a new name: an activity that an open run scheduled waits on the old one', () => {
  assert.deepEqual({ ...taskQueues }, {
    QUEUE_LIGHT: 'steward-light',
    QUEUE_HEAVY: 'steward-heavy',
    QUEUE_FINDINGS: 'steward-findings',
    QUEUE_FINDINGS_WATCH: 'steward-findings-watch',
    QUEUE_FINDINGS_CHECKS: 'steward-findings-checks',
    QUEUE_FIX: 'steward-fix',
    QUEUE_AUDIT: 'steward-audit',
    QUEUE_AUDIT_FAST: 'steward-audit-fast',
  });
});

test('the hosted activity concurrency is 1, the serial-Lighthouse constraint', () => {
  assert.equal(HOSTED_ACTIVITY_CONCURRENCY, 1);
});

test('the fast queue runs four at a time, and it is a different number on purpose', () => {
  assert.equal(HOSTED_FAST_ACTIVITY_CONCURRENCY, 4);
  assert.notEqual(
    HOSTED_FAST_ACTIVITY_CONCURRENCY,
    HOSTED_ACTIVITY_CONCURRENCY,
    'a fast audit launches no browser, so the serial rule does not reach it — and the public ' +
      'tool it serves is synchronous, so a caller must not queue behind three others',
  );
});

test('each queue takes its own cap from the registry, never the SDK default of 100', () => {
  assert.equal(HOSTED_FINDINGS_ACTIVITY_CONCURRENCY, 10, 'no browser runs on the findings queue since STW-716');
  assert.equal(HOSTED_FINDINGS_CHECKS_ACTIVITY_CONCURRENCY, 2, 'the two Chromium checks the findings queue allowed before, so the worst case does not grow');
  assert.deepEqual(
    hostedRegistry().map((each) => [each.taskQueue, each.maxConcurrentActivityTaskExecutions]),
    [
      [QUEUE_AUDIT, HOSTED_ACTIVITY_CONCURRENCY],
      [QUEUE_AUDIT_FAST, HOSTED_FAST_ACTIVITY_CONCURRENCY],
      [QUEUE_FINDINGS, HOSTED_FINDINGS_ACTIVITY_CONCURRENCY],
      [QUEUE_FINDINGS_WATCH, HOSTED_FINDINGS_WATCH_ACTIVITY_CONCURRENCY],
      [QUEUE_FINDINGS_CHECKS, HOSTED_FINDINGS_CHECKS_ACTIVITY_CONCURRENCY],
      [QUEUE_FIX, HOSTED_FIX_ACTIVITY_CONCURRENCY],
    ],
  );
  assert.equal(HOSTED_FINDINGS_WATCH_ACTIVITY_CONCURRENCY, 1, 'one watch attempt at a time: each can launch Chromium');
});

test('the local worker serves two queues on Cloud, four on the local dev server, never steward-findings', async () => {
  const { LOCAL_WORKER_QUEUES, IS_TEMPORAL_CLOUD, localWorkerQueues, QUEUE_LIGHT, QUEUE_HEAVY } = await import(
    '../../src/config.js'
  );
  assert.deepEqual(
    [...localWorkerQueues(true)],
    [QUEUE_LIGHT, QUEUE_HEAVY],
    'on Cloud the hosted worker owns the audit queues; a local poller there runs stale audit code after a merge',
  );
  assert.deepEqual(
    [...localWorkerQueues(false)],
    [QUEUE_LIGHT, QUEUE_HEAVY, QUEUE_AUDIT, QUEUE_AUDIT_FAST],
    'the local dev server has no hosted worker, so the local machine keeps the audit queues',
  );
  assert.deepEqual([...LOCAL_WORKER_QUEUES], [...localWorkerQueues(IS_TEMPORAL_CLOUD)], 'the constant resolves from the connection');
  assert.ok(!LOCAL_WORKER_QUEUES.includes(QUEUE_FINDINGS), 'a second poller on steward-findings lets an old-code local worker fail a hosted run');
  assert.ok(!localWorkerQueues(false).includes(QUEUE_FINDINGS_CHECKS), 'the checks queue has the hosted worker alone');
});

test('the local worker registers awaitPublishPrMerge, which reviewPost schedules on steward-light', async () => {
  const activities = await import('../../src/activities/index.js');
  const { MERGE_WAIT_OPTIONS } = await import('../../src/workflows/review-post.js');
  const { QUEUE_LIGHT, localWorkerQueues } = await import('../../src/config.js');
  assert.equal(typeof activities.awaitPublishPrMerge, 'function', 'the activities index exports it');
  assert.equal(MERGE_WAIT_OPTIONS.taskQueue, QUEUE_LIGHT);
  assert.ok(localWorkerQueues(true).includes(QUEUE_LIGHT) && localWorkerQueues(false).includes(QUEUE_LIGHT));
  assert.ok(
    !hostedRegistry().some((each) => Object.keys(each.activities).includes('awaitPublishPrMerge')),
    'the publish merge wait needs no hosted poller: steward-light is local only',
  );
});

test('only the fix queue shortens the heartbeat throttle, so a retry reads details at most 10 seconds old', () => {
  assert.deepEqual(
    hostedRegistry().flatMap((each) => (each.maxHeartbeatThrottleInterval ? [[each.taskQueue, each.maxHeartbeatThrottleInterval]] : [])),
    [[QUEUE_FIX, '10 seconds']],
  );
});

test('the registry serves six distinct queues, audit then fast then findings then watch then checks then fix', () => {
  const queues = [QUEUE_AUDIT, QUEUE_AUDIT_FAST, QUEUE_FINDINGS, QUEUE_FINDINGS_WATCH, QUEUE_FINDINGS_CHECKS, QUEUE_FIX];
  assert.deepEqual(hostedRegistry().map((each) => each.taskQueue), queues);
  assert.equal(new Set(queues).size, 6, 'sharing a queue would be sharing the cap');
});

test('the fix queue registers fixWork and fixReview, one at a time; Publish runs on steward-findings; the workflow schedules each there', async () => {
  assert.equal(QUEUE_FIX, 'steward-fix');
  assert.deepEqual(names(QUEUE_FIX), ['fixWork', 'fixReview']);
  assert.equal(HOSTED_FIX_ACTIVITY_CONCURRENCY, 1, 'one clone directory and one fixer user: the cap is what makes "stop every fixer process" safe');
  assert.equal(entryFor(QUEUE_FIX).carriesWorkflows, false);
  for (const entry of hostedRegistry().filter((each) => each.taskQueue !== QUEUE_FIX)) {
    assert.ok(!('fixWork' in entry.activities), `${entry.taskQueue} must not run a fix`);
    assert.ok(!('fixReview' in entry.activities), `${entry.taskQueue} must not run a review: only the fix queue's cap of one makes stopping every fixer process safe`);
  }
  assert.ok(names(QUEUE_FINDINGS).includes('fixPublish'));
  assert.deepEqual(hostedRegistry().filter((entry) => 'fixBaseCheck' in entry.activities).map((entry) => entry.taskQueue), [QUEUE_FINDINGS]);
  const { FIX_BASE_CHECK_OPTIONS, FIX_WORK_OPTIONS, FIX_PUBLISH_FAST_OPTIONS, FIX_PUBLISH_SLOW_OPTIONS } = await import('../../src/workflows/fix-attempt.js');
  assert.equal(FIX_BASE_CHECK_OPTIONS.taskQueue, QUEUE_FINDINGS);
  assert.equal(FIX_WORK_OPTIONS.taskQueue, QUEUE_FIX);
  assert.equal(FIX_PUBLISH_FAST_OPTIONS.taskQueue, QUEUE_FINDINGS);
  assert.equal(FIX_PUBLISH_SLOW_OPTIONS.taskQueue, QUEUE_FINDINGS);
  const { BROWSER_ACTIVITY_TYPES } = await import('../../src/lib/recycle-policy.js');
  assert.ok(BROWSER_ACTIVITY_TYPES.has('fixWork'), "the agent's npm run look launches Chromium, so Work arms the recycle");
  assert.ok(BROWSER_ACTIVITY_TYPES.has('fixReview'), "the reviewer's look launches Chromium, so Review arms the recycle");
  const { FIX_REVIEW_OPTIONS } = await import('../../src/lib/fix-review.js');
  assert.equal(FIX_REVIEW_OPTIONS.taskQueue, QUEUE_FIX);
});

test('runFindingChecks is registered on the checks queue and, for a check scheduled before the move, on steward-findings', async () => {
  assert.equal(QUEUE_FINDINGS_CHECKS, 'steward-findings-checks');
  assert.deepEqual(names(QUEUE_FINDINGS_CHECKS), ['runFindingChecks'], 'the checks queue serves the browser checks and nothing else');
  assert.ok(
    names(QUEUE_FINDINGS).includes('runFindingChecks'),
    'a check keeps the queue it was scheduled on for every retry, so one scheduled before the deploy completes on steward-findings',
  );
  assert.equal(entryFor(QUEUE_FINDINGS_CHECKS).carriesWorkflows, false);
  const { BROWSER_ACTIVITY_TYPES } = await import('../../src/lib/recycle-policy.js');
  assert.ok(BROWSER_ACTIVITY_TYPES.has('runFindingChecks'), 'an activity that can launch Chromium arms the recycle');
});

test('the watch queue registers watchFinding alone, and the recycle policy counts it', async () => {
  assert.deepEqual(names(QUEUE_FINDINGS_WATCH), ['watchFinding']);
  assert.ok(!names(QUEUE_FINDINGS).includes('watchFinding'), 'a watch attempt on steward-findings would hold a verdict write\'s slot');
  const { BROWSER_ACTIVITY_TYPES } = await import('../../src/lib/recycle-policy.js');
  assert.ok(BROWSER_ACTIVITY_TYPES.has('watchFinding'), 'an activity that can launch Chromium arms the recycle');
});

test('every registered activity is a function', () => {
  for (const entry of hostedRegistry()) {
    for (const [name, fn] of Object.entries(entry.activities)) {
      assert.equal(typeof fn, 'function', `${entry.taskQueue}: ${name} is not a function`);
    }
  }
});

test('the audit and findings queues carry the workflow bundle; the fast queue never does', () => {
  assert.deepEqual(
    hostedRegistry().map((each) => [each.taskQueue, each.carriesWorkflows]),
    [
      [QUEUE_AUDIT, true],
      [QUEUE_AUDIT_FAST, false],
      [QUEUE_FINDINGS, true],
      [QUEUE_FINDINGS_WATCH, false],
      [QUEUE_FINDINGS_CHECKS, false],
      [QUEUE_FIX, false],
    ],
    'the fast queue is activities only, so it can never be given a deep audit',
  );
});

