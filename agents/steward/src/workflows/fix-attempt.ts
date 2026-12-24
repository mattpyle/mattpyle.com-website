import { RetryState } from '@temporalio/common';
import * as wf from '@temporalio/workflow';
import type { ActivityOptions } from '@temporalio/workflow';
import type { findingsActivities, fixActivities } from '../hosted-registry.js';
import type {
  BaseNotKnownDetails,
  BaseRedDetails,
  FixBaseCheckInput,
  FixBaseCheckResult,
  FixPublishInput,
  FixWorkInput,
  FixWorkResult,
} from '../activities/fix-attempt.js';
import { WORK_FAULT_TYPES } from '../lib/fix-attempt-faults.js';
import { QUEUE_FINDINGS, QUEUE_FIX } from '../lib/task-queues.js';

export const FIX_WORK_OPTIONS = {
  taskQueue: QUEUE_FIX,
  startToCloseTimeout: '60 minutes',
  heartbeatTimeout: '60 seconds',
  cancellationType: wf.ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
  retry: {
    maximumAttempts: 3,
    initialInterval: '30 seconds',
    backoffCoefficient: 2,
    nonRetryableErrorTypes: [...WORK_FAULT_TYPES],
  },
} satisfies ActivityOptions;

export const FIX_BASE_CHECK_PATCH = 'fix-attempt-base-check';

export const FIX_RECUT_BEFORE_PR_PATCH = 'fix-attempt-recut-before-pr';

export const RECUT_BEFORE_PR_LIMIT = 1;

export const FIX_BASE_CHECK_OPTIONS = {
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  scheduleToCloseTimeout: '3 days',
  retry: { initialInterval: '10 minutes', backoffCoefficient: 1 },
} satisfies ActivityOptions;

export const FIX_PUBLISH_FAST_OPTIONS = {
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: { initialInterval: '1 second', backoffCoefficient: 2, maximumInterval: '30 seconds', maximumAttempts: 8 },
} satisfies ActivityOptions;

export const FIX_PUBLISH_SLOW_OPTIONS = {
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: { initialInterval: '10 minutes', backoffCoefficient: 1 },
} satisfies ActivityOptions;

export interface FixAttemptInput {
  repo: string;
  site: string;
  key: string;
  afterPr?: string;
  recutCause?: RedRecutCause;
}

export interface RedRecutCause {
  kind: 'red';
  sha: string;
  checks: string[];
}

export type FixAttemptOutcome = 'pull-request' | 'checks-failed' | 'refused' | 'no-change' | 'agent-failed' | 'publish-refused' | 'base-red';

export interface FixAttemptBase {
  sha: string | null;
  red: { check: string; sha: string } | null;
  known: boolean;
}

interface FixAttemptCommon {
  prUrl: string | null;
  branch: string | null;
  reason: string | null;
  base?: FixAttemptBase | null;
  recuts?: number;
}

export type FixAttemptResult =
  | (FixAttemptCommon & { outcome: Exclude<FixAttemptOutcome, 'base-red' | 'refused'>; work: FixWorkResult })
  | (FixAttemptCommon & { outcome: 'refused'; work: FixWorkResult | null })
  | (FixAttemptCommon & { outcome: 'base-red'; work: null });

export interface FixAttemptSteps {
  baseCheck(input: FixBaseCheckInput): Promise<FixBaseCheckResult>;
  work(input: FixWorkInput): Promise<FixWorkResult>;
  publishFast(input: FixPublishInput): Promise<{ prUrl: string }>;
  publishSlow(input: FixPublishInput): Promise<{ prUrl: string }>;
}

function refusedByGitHub(err: unknown): string | null {
  if (!(err instanceof wf.ActivityFailure)) return null;
  const cause = err.cause;
  if (cause instanceof wf.ApplicationFailure && cause.nonRetryable) return `${cause.type ?? 'error'}: ${cause.message}`;
  return null;
}

function causes(err: unknown): unknown[] {
  const out: unknown[] = [];
  for (let at: unknown = err; at instanceof Error && out.length < 10; at = (at as { cause?: unknown }).cause) out.push(at);
  return out;
}

function failureOfType<T>(err: unknown, type: string): { failure: wf.ApplicationFailure; details: T | null } | null {
  for (const at of causes(err)) {
    if (at instanceof wf.ApplicationFailure && at.type === type) return { failure: at, details: (at.details?.[0] as T | undefined) ?? null };
  }
  return null;
}

export function baseRedAtBound(err: unknown): { reason: string; base: FixAttemptBase } | null {
  if (!(err instanceof wf.ActivityFailure) || err.retryState !== RetryState.TIMEOUT) return null;
  const red = failureOfType<BaseRedDetails>(err, 'BaseRed');
  if (red?.details) {
    const { check, sha, conclusion } = red.details;
    return {
      reason: `${check} ended ${conclusion} on ${sha}, and no green run came in three days`,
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

export async function runFixAttempt(input: FixAttemptInput, steps: FixAttemptSteps): Promise<FixAttemptResult> {
  const workflowId = wf.workflowInfo().workflowId;
  const mode = { loop: true as const, ...(input.afterPr ? { afterPr: input.afterPr } : {}) };

  const checkBase = async (): Promise<FixAttemptBase | FixAttemptResult> => {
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
    return { sha: checked.sha, red: null, known: true };
  };

  let base: FixAttemptBase | null = null;
  if (wf.patched(FIX_BASE_CHECK_PATCH)) {
    const checked = await checkBase();
    if ('outcome' in checked) return checked;
    base = checked;
  }

  const recutBeforePr = base !== null && wf.patched(FIX_RECUT_BEFORE_PR_PATCH);
  let recuts = 0;
  let work: FixWorkResult;
  for (;;) {
    const recutOnOverlap = recutBeforePr && recuts < RECUT_BEFORE_PR_LIMIT;
    work = await steps.work({
      repo: input.repo,
      site: input.site,
      key: input.key,
      workflowId,
      ...mode,
      ...(base?.sha ? { baseSha: base.sha } : {}),
      ...(recutOnOverlap ? { recutOnOverlap: true as const } : {}),
      ...(input.recutCause?.kind === 'red' ? { recutCause: input.recutCause } : {}),
    });
    if (work.outcome.kind !== 'base-moved' || !recutOnOverlap) break;
    recuts++;
    wf.log.info('fix work: master changed the fixed files; cutting again before any pull request', {
      base: work.outcome.base,
      head: work.outcome.head,
      overlap: work.outcome.overlap,
    });
    const checked = await checkBase();
    if ('outcome' in checked) return { ...checked, recuts };
    base = checked;
  }
  const counted = recuts > 0 ? { recuts } : {};
  const outcome = work.outcome;
  switch (outcome.kind) {
    case 'checks-failed':
      return { outcome: 'checks-failed', prUrl: null, branch: null, reason: `${outcome.check} exited ${outcome.exitCode}${outcome.timedOut ? ' (timed out)' : ''}`, work, base, ...counted };
    case 'refused':
      return { outcome: 'refused', prUrl: null, branch: null, reason: outcome.reason, work, base, ...counted };
    case 'no-change':
      return { outcome: 'no-change', prUrl: null, branch: null, reason: 'the agent changed nothing', work, base, ...counted };
    case 'agent-failed':
      return { outcome: 'agent-failed', prUrl: null, branch: null, reason: outcome.reason, work, base, ...counted };
    case 'base-moved':
      return { outcome: 'agent-failed', prUrl: null, branch: null, reason: `Work answered base-moved without being asked to: ${outcome.reason}`, work, base, ...counted };
    case 'branch':
      break;
  }

  const publishInput: FixPublishInput = { branch: outcome.branch, pr: outcome.pr };
  const refused = (why: string): FixAttemptResult => ({ outcome: 'publish-refused', prUrl: null, branch: outcome.branch, reason: why, work, base, ...counted });
  try {
    const { prUrl } = await steps.publishFast(publishInput);
    return { outcome: 'pull-request', prUrl, branch: outcome.branch, reason: null, work, base, ...counted };
  } catch (err) {
    if (wf.isCancellation(err)) throw err;
    const why = refusedByGitHub(err);
    if (why) return refused(why);
    wf.log.warn('fix publish: fast retries spent, retrying slowly', { branch: outcome.branch });
  }
  try {
    const { prUrl } = await steps.publishSlow(publishInput);
    return { outcome: 'pull-request', prUrl, branch: outcome.branch, reason: null, work, base, ...counted };
  } catch (err) {
    const why = refusedByGitHub(err);
    if (why) return refused(why);
    throw err;
  }
}

const checking = wf.proxyActivities<Pick<typeof findingsActivities, 'fixBaseCheck'>>(FIX_BASE_CHECK_OPTIONS);
const working = wf.proxyActivities<Pick<typeof fixActivities, 'fixWork'>>(FIX_WORK_OPTIONS);
const publishingFast = wf.proxyActivities<Pick<typeof findingsActivities, 'fixPublish'>>(FIX_PUBLISH_FAST_OPTIONS);
const publishingSlow = wf.proxyActivities<Pick<typeof findingsActivities, 'fixPublish'>>(FIX_PUBLISH_SLOW_OPTIONS);

export async function fixAttemptWorkflow(input: FixAttemptInput): Promise<FixAttemptResult> {
  return runFixAttempt(input, {
    baseCheck: checking.fixBaseCheck,
    work: working.fixWork,
    publishFast: publishingFast.fixPublish,
    publishSlow: publishingSlow.fixPublish,
  });
}
