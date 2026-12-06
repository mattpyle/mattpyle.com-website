import { RetryState } from '@temporalio/common';
import * as wf from '@temporalio/workflow';
import type { ActivityOptions } from '@temporalio/workflow';
import type * as activities from '../activities/index.js';
import type {
  BaseNotKnownDetails,
  BaseRedDetails,
  FixBaseCheckInput,
  FixBaseCheckResult,
  FixPublishInput,
  FixWorkInput,
  FixWorkResult,
} from '../activities/fix-attempt.js';

/**
 * A fix attempt (STW-756): one fix for one finding, in three activities.
 *
 * 0. **The base check** (`fixBaseCheck`) on `steward-findings`, behind the
 *    marker `fix-attempt-base-check` (STW-763): Work's gate, then whether CI
 *    passed "Site tests & astro check" on the head of `master`. Temporal retries
 *    it every ten minutes for up to three days while `master` is red or has no
 *    result ({@link FIX_BASE_CHECK_OPTIONS}); the workflow has no timer loop.
 *    It returns the green commit, which Work clones and commits on, or the
 *    gate's refusal. At its bound the attempt ends `base-red`.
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
 * The mode changes what the activities are told and nothing else. Both
 * modes schedule the same activities, the base check, Work, then Publish, in
 * the same order with the same options, so a closed proof run replays the same commands
 * whichever way the code now reads its input. `tests/workflows/fix-attempt.test.ts`
 * holds that with one test that runs both modes. The mode reaches Work as
 * `loop: true` and Publish as `ready: true` on the text, so an activity input
 * that an earlier build recorded, which has neither field, keeps its meaning
 * (determinism rule 3).
 *
 * `findingWorkflow` does not start the child yet, so no open finding run
 * replays through it. The closed proof runs in the namespace do: they have no
 * base check, so it sits behind {@link FIX_BASE_CHECK_PATCH} until they leave
 * the namespace's retention (determinism rule 6). The marker is in this
 * workflow, and `findingWorkflow` carries nothing for it. The fixture
 * `fix-attempt-proof-pre-base-check.bin` in `tests/workflows/replay.test.ts`
 * holds a run from before it.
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
 * The marker on the base check. A history without it is a run from before
 * STW-763: it went straight to Work, read the head of the default branch in
 * Work, and its result has no `base`.
 */
export const FIX_BASE_CHECK_PATCH = 'fix-attempt-base-check';

/**
 * The base check's options (card STW-756, point 5.16, item 3). This is
 * Temporal's infrequent polling by an activity's retries
 * (`/design-patterns/polling`): a fixed interval and nothing in the history.
 *
 * - **Ten minutes, a coefficient of 1, no limit on attempts.** The CI job took
 *   77 and 86 seconds on the last two pushes to `master`, so a result pending
 *   at one read is known at the next. Of eight pushes read on 2026-12-05, two
 *   were red, and the next green push came 14 and 77 minutes later.
 * - **Three days schedule-to-close.** It covers a weekend. The server schedules
 *   no retry past it, so the wait can end one interval early. About 430 reads,
 *   each one billed action.
 * - **One minute start-to-close, and no heartbeat.** The read is about three
 *   requests and lasts seconds, as Publish's does.
 * - **No non-retryable types.** `BaseRed` and `BaseNotKnown` are retryable by
 *   their own flag. `gh` throws a refused credential, a 404 and a 422
 *   non-retryable itself, and a rate limit or a 5xx retryable.
 */
export const FIX_BASE_CHECK_OPTIONS = {
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  scheduleToCloseTimeout: '3 days',
  retry: { initialInterval: '10 minutes', backoffCoefficient: 1 },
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

export type FixAttemptOutcome = 'pull-request' | 'checks-failed' | 'refused' | 'no-change' | 'agent-failed' | 'publish-refused' | 'base-red';

/**
 * What the base check found (STW-763). Null on a run whose history has no base
 * check; absent on a result an earlier build recorded.
 */
export interface FixAttemptBase {
  /** The commit that was read, or null when no read named one. */
  sha: string | null;
  /** The red check and its commit, when the last read was red. */
  red: { check: string; sha: string } | null;
  /** True when the last read held a completed run with a result: green, or red. */
  known: boolean;
}

interface FixAttemptCommon {
  prUrl: string | null;
  branch: string | null;
  /** One line on why the fix could not go on, or null for a pull request. */
  reason: string | null;
  base?: FixAttemptBase | null;
}

/**
 * A union on the outcome: `work` is null on exactly two endings, `base-red`
 * and a `refused` that came from the base check's gate.
 */
export type FixAttemptResult =
  | (FixAttemptCommon & { outcome: Exclude<FixAttemptOutcome, 'base-red' | 'refused'>; work: FixWorkResult })
  | (FixAttemptCommon & { outcome: 'refused'; work: FixWorkResult | null })
  | (FixAttemptCommon & { outcome: 'base-red'; work: null });

/** The activities the body calls, so a test can give it stubs with short timers. */
export interface FixAttemptSteps {
  baseCheck(input: FixBaseCheckInput): Promise<FixBaseCheckResult>;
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

/** The chain of causes under a failure, the failure first. */
function causes(err: unknown): unknown[] {
  const out: unknown[] = [];
  for (let at: unknown = err; at instanceof Error && out.length < 10; at = (at as { cause?: unknown }).cause) out.push(at);
  return out;
}

/** The first failure of `type` in the chain, with its first detail. */
function failureOfType<T>(err: unknown, type: string): { failure: wf.ApplicationFailure; details: T | null } | null {
  for (const at of causes(err)) {
    if (at instanceof wf.ApplicationFailure && at.type === type) return { failure: at, details: (at.details?.[0] as T | undefined) ?? null };
  }
  return null;
}

/**
 * The base check's failure at its bound (point 5.16, item 4). The failure holds
 * the last read only, so the retry state decides: a timeout means three days
 * passed with no green read, and the attempt ends `base-red`. Anything else,
 * such as a refused credential, is a fault and is thrown. Exported for the
 * tests, which build each shape of the chain.
 */
export function baseRedAtBound(err: unknown): { reason: string; base: FixAttemptBase } | null {
  if (!(err instanceof wf.ActivityFailure) || err.retryState !== RetryState.TIMEOUT) return null;
  const red = failureOfType<BaseRedDetails>(err, 'BaseRed');
  if (red?.details) {
    const { check, sha, conclusion } = red.details;
    return {
      reason: `${check} ended ${conclusion} on ${sha}, the head of master, and no green run came in three days`,
      base: { sha, red: { check, sha }, known: true },
    };
  }
  const unknown = failureOfType<BaseNotKnownDetails>(err, 'BaseNotKnown')?.details ?? null;
  const last = unknown
    ? unknown.status === null
      ? `; the last read found no run on ${unknown.sha}`
      : `; the last read found the run ${unknown.status}${unknown.conclusion ? ` (${unknown.conclusion})` : ''} on ${unknown.sha}`
    : '';
  return { reason: `CI gave no result for master in three days${last}`, base: { sha: unknown?.sha ?? null, red: null, known: false } };
}

/** The workflow's body. Exported for the stub in `tests/helpers/fix-attempt-stub.ts`. */
export async function runFixAttempt(input: FixAttemptInput, steps: FixAttemptSteps): Promise<FixAttemptResult> {
  const workflowId = wf.workflowInfo().workflowId;
  const mode = input.proof === true ? {} : { loop: true as const, ...(input.afterPr ? { afterPr: input.afterPr } : {}) };

  // The base check (STW-763). A history from before it has no marker and goes straight to Work.
  let base: FixAttemptBase | null = null;
  if (wf.patched(FIX_BASE_CHECK_PATCH)) {
    let checked: FixBaseCheckResult;
    try {
      checked = await steps.baseCheck({ repo: input.repo, site: input.site, key: input.key, ...mode });
    } catch (err) {
      const bound = baseRedAtBound(err);
      if (!bound) throw err;
      wf.log.warn('fix base check: no green read of master by the bound', { reason: bound.reason });
      return { outcome: 'base-red', prUrl: null, branch: null, reason: bound.reason, work: null, base: bound.base };
    }
    if (checked.kind === 'refused') {
      return { outcome: 'refused', prUrl: null, branch: null, reason: checked.reason, work: null, base: null };
    }
    base = { sha: checked.sha, red: null, known: true };
  }

  const work = await steps.work({
    repo: input.repo,
    site: input.site,
    key: input.key,
    workflowId,
    ...mode,
    ...(base?.sha ? { baseSha: base.sha } : {}),
  });
  const outcome = work.outcome;
  switch (outcome.kind) {
    case 'checks-failed':
      return { outcome: 'checks-failed', prUrl: null, branch: null, reason: `${outcome.check} exited ${outcome.exitCode}${outcome.timedOut ? ' (timed out)' : ''}`, work, base };
    case 'refused':
      return { outcome: 'refused', prUrl: null, branch: null, reason: outcome.reason, work, base };
    case 'no-change':
      return { outcome: 'no-change', prUrl: null, branch: null, reason: 'the agent changed nothing', work, base };
    case 'agent-failed':
      return { outcome: 'agent-failed', prUrl: null, branch: null, reason: outcome.reason, work, base };
    case 'branch':
      break;
  }

  const publishInput: FixPublishInput = { branch: outcome.branch, pr: outcome.pr };
  const refused = (why: string): FixAttemptResult => ({ outcome: 'publish-refused', prUrl: null, branch: outcome.branch, reason: why, work, base });
  try {
    const { prUrl } = await steps.publishFast(publishInput);
    return { outcome: 'pull-request', prUrl, branch: outcome.branch, reason: null, work, base };
  } catch (err) {
    if (wf.isCancellation(err)) throw err;
    const why = refusedByGitHub(err);
    if (why) return refused(why);
    wf.log.warn('fix publish: fast retries spent, retrying slowly', { branch: outcome.branch });
  }
  try {
    const { prUrl } = await steps.publishSlow(publishInput);
    return { outcome: 'pull-request', prUrl, branch: outcome.branch, reason: null, work, base };
  } catch (err) {
    const why = refusedByGitHub(err);
    if (why) return refused(why);
    throw err;
  }
}

const checking = wf.proxyActivities<Pick<typeof activities, 'fixBaseCheck'>>(FIX_BASE_CHECK_OPTIONS);
const working = wf.proxyActivities<Pick<typeof activities, 'fixWork'>>(FIX_WORK_OPTIONS);
const publishingFast = wf.proxyActivities<Pick<typeof activities, 'fixPublish'>>(FIX_PUBLISH_FAST_OPTIONS);
const publishingSlow = wf.proxyActivities<Pick<typeof activities, 'fixPublish'>>(FIX_PUBLISH_SLOW_OPTIONS);

export async function fixAttemptWorkflow(input: FixAttemptInput): Promise<FixAttemptResult> {
  return runFixAttempt(input, {
    baseCheck: checking.fixBaseCheck,
    work: working.fixWork,
    publishFast: publishingFast.fixPublish,
    publishSlow: publishingSlow.fixPublish,
  });
}
