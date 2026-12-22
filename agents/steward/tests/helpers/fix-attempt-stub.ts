import * as wf from '@temporalio/workflow';
import type { FixBaseCheckInput, FixBaseCheckResult, FixPublishInput, FixWorkInput, FixWorkResult } from '../../src/activities/fix-attempt.js';
import { FIX_BASE_CHECK_OPTIONS, FIX_WORK_OPTIONS, runFixAttempt, type FixAttemptInput, type FixAttemptResult } from '../../src/workflows/fix-attempt.js';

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
const workingWithShortTimeout = wf.proxyActivities<{ fixWork(input: FixWorkInput): Promise<FixWorkResult> }>({
  ...workOptions,
  heartbeatTimeout: '3 seconds',
  retry: { ...FIX_WORK_OPTIONS.retry, initialInterval: '100 milliseconds' },
});
const publishing = wf.proxyActivities<{ fixPublish(input: FixPublishInput): Promise<{ prUrl: string }> }>({
  startToCloseTimeout: '1 minute',
  retry: { initialInterval: '1 second', maximumAttempts: 2 },
});

export async function fixAttemptStub(input: FixAttemptInput): Promise<FixAttemptResult> {
  return runFixAttempt(input, { baseCheck: checking.fixBaseCheck, work: working.fixWork, publishFast: publishing.fixPublish, publishSlow: publishing.fixPublish });
}

export async function fixAttemptTimeoutStub(input: FixAttemptInput): Promise<FixAttemptResult> {
  return runFixAttempt(input, { baseCheck: checking.fixBaseCheck, work: workingWithShortTimeout.fixWork, publishFast: publishing.fixPublish, publishSlow: publishing.fixPublish });
}
