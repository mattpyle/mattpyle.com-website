import * as wf from '@temporalio/workflow';
import type * as activities from '../activities/index.js';

/**
 * The fix experiment (STW-753): one fix for one finding, run as one activity on
 * the hosted worker, started by hand with `steward finding fix-experiment`. It
 * runs beside the live loop. Nothing in `findingWorkflow` starts it, and no
 * open run replays through it.
 *
 * The workflow runs on `steward-findings`, which carries the bundle, and
 * schedules `runFixExperiment` on `steward-fix-experiment`.
 *
 * Three attempts. A failure the activity raises itself is non-retryable, so a
 * bad fix is not run again blindly; a lost worker, a missed heartbeat or a
 * GitHub error retries, and the retry returns the branch and pull request an
 * earlier attempt made.
 */

/** Duplicated from `config.ts` (determinism rule 9). */
const QUEUE_FIX_EXPERIMENT = 'steward-fix-experiment';

export interface FixExperimentWorkflowInput {
  /** `owner/name` of the findings repository. */
  repo: string;
  site: string;
  key: string;
}

const fixing = wf.proxyActivities<Pick<typeof activities, 'runFixExperiment'>>({
  taskQueue: QUEUE_FIX_EXPERIMENT,
  startToCloseTimeout: '90 minutes',
  heartbeatTimeout: '2 minutes',
  retry: {
    maximumAttempts: 3,
    initialInterval: '30 seconds',
    backoffCoefficient: 2,
  },
});

export async function fixExperimentWorkflow(input: FixExperimentWorkflowInput) {
  return await fixing.runFixExperiment({ ...input, workflowId: wf.workflowInfo().workflowId });
}
