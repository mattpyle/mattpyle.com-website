import { MockActivityEnvironment } from '@temporalio/testing';
import { publishScorecardRun, type PublishScorecardRunInput, type PublishScorecardRunResult } from '../../src/activities/scorecard.js';

export function publishInActivity(
  input: PublishScorecardRunInput,
  startToCloseTimeoutMs = 300_000,
): Promise<PublishScorecardRunResult> {
  return new MockActivityEnvironment({ startToCloseTimeoutMs }).run(publishScorecardRun, input) as Promise<PublishScorecardRunResult>;
}
