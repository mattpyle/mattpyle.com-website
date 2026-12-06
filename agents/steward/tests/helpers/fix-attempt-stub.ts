import * as wf from '@temporalio/workflow';
import type { FixBaseCheckInput, FixBaseCheckResult, FixPublishInput, FixWorkInput, FixWorkResult } from '../../src/activities/fix-attempt.js';
import { FIX_BASE_CHECK_OPTIONS, FIX_WORK_OPTIONS, runFixAttempt, type FixAttemptInput, type FixAttemptResult } from '../../src/workflows/fix-attempt.js';

/**
 * `fixAttemptWorkflow`'s own body (`runFixAttempt`) with Work's options as the
 * real workflow sets them, except two timers made short enough for a real dev
 * server: a three-second heartbeat timeout and a one-second first retry.
 * The base check (STW-763) keeps its real policy but a one-second interval and
 * a 20-second bound.
 * Every queue is the test's. `tests/workflows/fix-attempt.test.ts` runs it for
 * the heartbeat timeout and the cancel; the real values are pinned there too.
 */
const { taskQueue: _queue, ...workOptions } = FIX_WORK_OPTIONS;
const { taskQueue: _baseQueue, ...baseOptions } = FIX_BASE_CHECK_OPTIONS;
const checking = wf.proxyActivities<{ fixBaseCheck(input: FixBaseCheckInput): Promise<FixBaseCheckResult> }>({
  ...baseOptions,
  scheduleToCloseTimeout: '20 seconds',
  retry: { ...FIX_BASE_CHECK_OPTIONS.retry, initialInterval: '1 second' },
});
const working = wf.proxyActivities<{ fixWork(input: FixWorkInput): Promise<FixWorkResult> }>({
  ...workOptions,
  heartbeatTimeout: '3 seconds',
  retry: { ...FIX_WORK_OPTIONS.retry, initialInterval: '1 second' },
});
const publishing = wf.proxyActivities<{ fixPublish(input: FixPublishInput): Promise<{ prUrl: string }> }>({
  startToCloseTimeout: '1 minute',
  retry: { initialInterval: '1 second', maximumAttempts: 2 },
});

export async function fixAttemptStub(input: FixAttemptInput): Promise<FixAttemptResult> {
  return runFixAttempt(input, { baseCheck: checking.fixBaseCheck, work: working.fixWork, publishFast: publishing.fixPublish, publishSlow: publishing.fixPublish });
}
