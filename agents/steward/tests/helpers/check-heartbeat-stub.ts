import * as wf from '@temporalio/workflow';
import type { RunFindingChecksInput, RunFindingChecksResult } from '../../src/activities/verify-finding.js';

const checking = wf.proxyActivities<{ runFindingChecks(input: RunFindingChecksInput): Promise<RunFindingChecksResult> }>({
  startToCloseTimeout: '5 minutes',
  heartbeatTimeout: '3 seconds',
  retry: { maximumAttempts: 2, initialInterval: '100 milliseconds' },
});

export async function checkHeartbeatStub(input: RunFindingChecksInput): Promise<RunFindingChecksResult> {
  return checking.runFindingChecks(input);
}
