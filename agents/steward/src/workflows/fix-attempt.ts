import * as wf from '@temporalio/workflow';
import type { ActivityOptions } from '@temporalio/workflow';
import type * as activities from '../activities/index.js';
import type { FixPublishInput, FixWorkInput, FixWorkResult } from '../activities/fix-attempt.js';

/**
 * A fix attempt (STW-756): one fix for one finding, in two activities.
 *
 * 1. **Work** (`fixWork`) on `steward-fix`, whose cap is one: it clones the
 *    site, runs the agent with `look`, runs the checks, applies the refusals,
 *    and writes the commit and its branch. It returns the branch, or the
 *    outcome that stopped it.
 * 2. **Publish** (`fixPublish`) on `steward-findings`: it opens the pull
 *    request for that branch. A failed Publish never runs Work again.
 *
 * **Two modes, chosen by the input** (STW-760). With `proof: true`, set by
 * `steward finding fix-proof`, the fix behaves as the first build made it: the
 * hand-start gate, and a draft pull request named as a proof. Without the flag
 * it is the loop's fixer: Work's gate is the loop's (`attemptRefusal`, with
 * `afterPr` for a new attempt after a merged fix), and the pull request is
 * ready for review with the finding's title.
 *
 * The mode changes what the two activities are told and nothing else. Both
 * modes schedule the same two activities, Work then Publish, in the same
 * order with the same options, so a closed proof run replays the same commands
 * whichever way the code now reads its input. `tests/workflows/fix-attempt.test.ts`
 * holds that with one test that runs both modes. The mode reaches Work as
 * `loop: true` and Publish as `ready: true` on the text, so an activity input
 * that an earlier build recorded, which has neither field, keeps its meaning
 * (determinism rule 3).
 *
 * `findingWorkflow` does not start the child yet, so no open finding run
 * replays through it.
 *
 * Every ending (card STW-756, point 3) comes back as a result with a named
 * `outcome`, except a fault, which fails this workflow, and a cancel, which
 * ends it cancelled once Work has cleaned up. Nothing here starts a new attempt
 * by itself.
 *
 * Runs on `steward-findings`, which carries the bundle. No large data enters
 * the history: Work returns a branch name, the paths it changed and short
 * texts, and the commit holds the files.
 */

/** Duplicated from `config.ts` (determinism rule 9). */
const QUEUE_FIX = 'steward-fix';
const QUEUE_FINDINGS = 'steward-findings';

/** Duplicated from `WORK_FAULT_TYPES` in `activities/fix-attempt.ts`; a test pins the two together. */
const WORK_FAULT_TYPES = ['KeyMissing', 'KeyRejected', 'SudoRefused', 'ChangesUnreadable'];

/**
 * Work's options. Each value's basis (the STW-757 read-back, accepted on
 * 2026-12-05):
 *
 * - **60 minutes start-to-close.** The three measured parts took 173 s without
 *   `look` (record STW-755). The parts' own bounds sum to 59 minutes
 *   (`PART_BOUNDS_MS`), so each ends first with its own name; this catches a
 *   hang outside them.
 * - **60 seconds heartbeat timeout.** A timer in the worker heartbeats every
 *   five seconds, apart from the child processes, so a miss means a dead or
 *   blocked worker. The SDK sends one about every 48 seconds, half the billed
 *   heartbeats of Temporal's 30-second example. A cancel on a dead worker waits
 *   this long under `WAIT_CANCELLATION_COMPLETED`.
 * - **Three attempts** before the run ends (`/guides/worker-execution-affinity`,
 *   `/design-patterns/resumable-activity`). Each attempt starts again from
 *   Prepare. The bound also stops a fix that kills the worker by its memory.
 * - **30 seconds, doubling.** Railway restarts a dead process in seconds, and a
 *   redeploy in minutes; the retry waits on the queue with no schedule-to-start
 *   timeout.
 * - **`WAIT_CANCELLATION_COMPLETED`.** The workflow waits for Work to stop the
 *   `fixer` processes and remove the clone before it ends.
 */
export const FIX_WORK_OPTIONS = {
  taskQueue: QUEUE_FIX,
  startToCloseTimeout: '60 minutes',
  heartbeatTimeout: '60 seconds',
  cancellationType: wf.ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
  retry: {
    maximumAttempts: 3,
    initialInterval: '30 seconds',
    backoffCoefficient: 2,
    nonRetryableErrorTypes: WORK_FAULT_TYPES,
  },
} satisfies ActivityOptions;

/**
 * Publish's fast phase (`/design-patterns/fast-slow-retries`): one second,
 * doubling to 30, eight attempts, about 90 seconds in all. A GitHub 5xx or a
 * secondary rate limit usually clears within a minute.
 */
export const FIX_PUBLISH_FAST_OPTIONS = {
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: { initialInterval: '1 second', backoffCoefficient: 2, maximumInterval: '30 seconds', maximumAttempts: 8 },
} satisfies ActivityOptions;

/**
 * Publish's slow phase: every ten minutes with no limit on attempts. A GitHub
 * outage lasts hours; six attempts an hour.
 */
export const FIX_PUBLISH_SLOW_OPTIONS = {
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: { initialInterval: '10 minutes', backoffCoefficient: 1 },
} satisfies ActivityOptions;

export interface FixAttemptInput {
  /** `owner/name` of the findings repository. */
  repo: string;
  site: string;
  key: string;
  /** True for a fix started by hand (`steward finding fix-proof`). Absent is the loop's fixer. */
  proof?: true;
  /** The earlier fix's pull request, when this is a new attempt after a merged fix. Read in the loop's mode only. */
  afterPr?: string;
}

export type FixAttemptOutcome = 'pull-request' | 'checks-failed' | 'refused' | 'no-change' | 'agent-failed' | 'publish-refused';

export interface FixAttemptResult {
  outcome: FixAttemptOutcome;
  prUrl: string | null;
  branch: string | null;
  /** One line on why the fix could not go on, or null for a pull request. */
  reason: string | null;
  work: FixWorkResult;
}

/** The activities the body calls, so a test can give it stubs with short timers. */
export interface FixAttemptSteps {
  work(input: FixWorkInput): Promise<FixWorkResult>;
  publishFast(input: FixPublishInput): Promise<{ prUrl: string }>;
  publishSlow(input: FixPublishInput): Promise<{ prUrl: string }>;
}

/** A Publish failure that no retry will change: GitHub refused the request itself. */
function refusedByGitHub(err: unknown): string | null {
  if (!(err instanceof wf.ActivityFailure)) return null;
  const cause = err.cause;
  if (cause instanceof wf.ApplicationFailure && cause.nonRetryable) return `${cause.type ?? 'error'}: ${cause.message}`;
  return null;
}

/** The workflow's body. Exported for the stub in `tests/helpers/fix-attempt-stub.ts`. */
export async function runFixAttempt(input: FixAttemptInput, steps: FixAttemptSteps): Promise<FixAttemptResult> {
  const workflowId = wf.workflowInfo().workflowId;
  const work = await steps.work({
    repo: input.repo,
    site: input.site,
    key: input.key,
    workflowId,
    ...(input.proof === true ? {} : { loop: true as const, ...(input.afterPr ? { afterPr: input.afterPr } : {}) }),
  });
  const outcome = work.outcome;
  switch (outcome.kind) {
    case 'checks-failed':
      return { outcome: 'checks-failed', prUrl: null, branch: null, reason: `${outcome.check} exited ${outcome.exitCode}${outcome.timedOut ? ' (timed out)' : ''}`, work };
    case 'refused':
      return { outcome: 'refused', prUrl: null, branch: null, reason: outcome.reason, work };
    case 'no-change':
      return { outcome: 'no-change', prUrl: null, branch: null, reason: 'the agent changed nothing', work };
    case 'agent-failed':
      return { outcome: 'agent-failed', prUrl: null, branch: null, reason: outcome.reason, work };
    case 'branch':
      break;
  }

  const publishInput: FixPublishInput = { branch: outcome.branch, pr: outcome.pr };
  const refused = (why: string): FixAttemptResult => ({ outcome: 'publish-refused', prUrl: null, branch: outcome.branch, reason: why, work });
  try {
    const { prUrl } = await steps.publishFast(publishInput);
    return { outcome: 'pull-request', prUrl, branch: outcome.branch, reason: null, work };
  } catch (err) {
    if (wf.isCancellation(err)) throw err;
    const why = refusedByGitHub(err);
    if (why) return refused(why);
    wf.log.warn('fix publish: fast retries spent, retrying slowly', { branch: outcome.branch });
  }
  try {
    const { prUrl } = await steps.publishSlow(publishInput);
    return { outcome: 'pull-request', prUrl, branch: outcome.branch, reason: null, work };
  } catch (err) {
    const why = refusedByGitHub(err);
    if (why) return refused(why);
    throw err;
  }
}

const working = wf.proxyActivities<Pick<typeof activities, 'fixWork'>>(FIX_WORK_OPTIONS);
const publishingFast = wf.proxyActivities<Pick<typeof activities, 'fixPublish'>>(FIX_PUBLISH_FAST_OPTIONS);
const publishingSlow = wf.proxyActivities<Pick<typeof activities, 'fixPublish'>>(FIX_PUBLISH_SLOW_OPTIONS);

export async function fixAttemptWorkflow(input: FixAttemptInput): Promise<FixAttemptResult> {
  return runFixAttempt(input, {
    work: working.fixWork,
    publishFast: publishingFast.fixPublish,
    publishSlow: publishingSlow.fixPublish,
  });
}
