import { randomUUID } from 'node:crypto';
import {
  ActivityExecutionFailedError,
  ApplicationFailure,
  CancelledFailure,
  TimeoutFailure,
  isGrpcDeadlineError,
} from '@temporalio/client';
import {
  AUDIT_FAST_ACTIVITY_TYPE,
  AUDIT_FAST_HEARTBEAT_TIMEOUT_MS,
  AUDIT_FAST_TASK_QUEUE,
  fastAuditActivityIdFor,
} from '@mattpyle/steward/agent-audit/deep-contract';

export const ACTIVITY_BUDGET_MS = 30_000;

export const ACTIVITY_MARGIN_MS = 5_000;

export const START_TO_CLOSE_MS = 36_000;

export const SCHEDULE_TO_START_MS = 8_000;

export const SCHEDULE_TO_CLOSE_MS = 38_000;

export const BACKSTOP_MS = 40_000;

export const MAXIMUM_ATTEMPTS = 1;

export const FALLBACK_MINIMUM_MS = 5_000;

export const BLOCKED_TARGET = 'BlockedTarget';

const FAILURE_TEXT = {
  timeout: (target) => `The audit of ${target} ran out of time and was not run a second time. Try again in a few minutes.`,
  refused: (target) =>
    `The audit worker could not finish the audit of ${target}, and it was not run a second time. Try again in a few minutes.`,
  'bad-address': (target) => `${target} cannot be audited: give a public website address, such as example.com.`,
  cancelled: (target) => `The audit of ${target} was stopped before it finished. Run it again.`,
};

export class FastAuditFailed extends Error {
  /**
   * @param {'timeout' | 'refused' | 'bad-address' | 'cancelled'} kind
   * @param {string} target
   * @param {string} reason
   * @param {unknown} cause
   */
  constructor(kind, target, reason, cause) {
    super(FAILURE_TEXT[kind](target), { cause });
    this.name = 'FastAuditFailed';
    this.kind = kind;
    this.reason = reason;
  }
}

class AttemptMayHaveRun extends Error {
  /**
   * @param {'timeout' | 'refused' | 'bad-address' | 'cancelled'} kind
   * @param {unknown} cause
   */
  constructor(kind, cause) {
    super(describeFailure(cause), { cause });
    this.name = 'AttemptMayHaveRun';
    this.kind = kind;
  }
}

class NoAttemptStarted extends Error {
  /**
   * @param {unknown} cause
   */
  constructor(cause) {
    super(describeFailure(cause), { cause });
    this.name = 'NoAttemptStarted';
  }
}

function defaultSuffix() {
  return randomUUID().slice(0, 8);
}

function isAlreadyStarted(err) {
  return err?.name === 'ActivityExecutionAlreadyStartedError';
}

const GENERIC_FAILURES = ['Activity execution failed', 'Activity task failed'];

function describeFailure(err) {
  let current = err;
  let best = '';
  for (let depth = 0; current instanceof Error && depth < 6; depth++) {
    if (current.message && !GENERIC_FAILURES.includes(current.message)) best = current.message;
    current = current.cause;
  }
  if (best) return best;
  return err instanceof Error ? err.message : String(err);
}

export function withPath(audit, path, activityId) {
  return { ...audit, tool: { ...audit.tool, path, ...(activityId ? { activityId } : {}) } };
}

function neverStarted(err) {
  return (
    err instanceof ActivityExecutionFailedError &&
    err.cause instanceof TimeoutFailure &&
    err.cause.timeoutType === 'SCHEDULE_TO_START'
  );
}

/**
 * @param {unknown} err
 * @returns {AttemptMayHaveRun}
 */
function failureAnswer(err) {
  if (isGrpcDeadlineError(err)) return new AttemptMayHaveRun('timeout', err);
  const cause = err instanceof ActivityExecutionFailedError ? err.cause : undefined;
  if (cause instanceof TimeoutFailure) return new AttemptMayHaveRun('timeout', err);
  if (cause instanceof ApplicationFailure && cause.type === BLOCKED_TARGET) {
    return new AttemptMayHaveRun('bad-address', err);
  }
  if (cause instanceof CancelledFailure) return new AttemptMayHaveRun('cancelled', err);
  return new AttemptMayHaveRun('refused', err);
}

function targetFor(url, origin) {
  try {
    return new URL(origin ?? url).origin;
  } catch {
    return String(origin ?? url);
  }
}

/**
 * @param {{ getClient: () => Promise<any>, runInFunction: (url: string, budgetMs: number) => Promise<any>, budgetMs: number, now?: () => Date, randomSuffix?: () => string, log?: (fields: Record<string, string | number>) => void, }} deps
 * @returns {(url: string, options?: { fresh?: boolean, origin?: string }) => Promise<any>}
 */
export function createFastAuditRunner({
  getClient,
  runInFunction,
  budgetMs,
  now = () => new Date(),
  randomSuffix = defaultSuffix,
  log = () => {},
}) {
  return async function runAudit(url, { fresh = false, origin } = {}) {
    const startedAt = now().getTime();
    try {
      return await standalone({ url, fresh, origin, getClient, now, randomSuffix, requestEnd: startedAt + budgetMs });
    } catch (err) {
      const target = targetFor(url, origin);
      if (!(err instanceof NoAttemptStarted)) {
        const attempt = err instanceof AttemptMayHaveRun ? err : failureAnswer(err);
        log({ path: '/mcp', outcome: 'fast-audit-failed', kind: attempt.kind, reason: attempt.message });
        throw new FastAuditFailed(attempt.kind, target, attempt.message, err);
      }
      const spent = now().getTime() - startedAt;
      const remaining = Math.min(ACTIVITY_BUDGET_MS, Math.max(0, budgetMs - spent));
      if (remaining < FALLBACK_MINIMUM_MS) {
        log({ path: '/mcp', outcome: 'fast-audit-failed', kind: 'timeout', reason: `${err.message}; ${remaining} ms left for the fallback` });
        throw new FastAuditFailed('timeout', target, err.message, err);
      }
      log({ path: '/mcp', outcome: 'fast-audit-fallback', reason: err.message });
      return withPath(await runInFunction(url, remaining), 'function');
    }
  };
}

async function standalone({ url, fresh, origin, getClient, now, randomSuffix, requestEnd }) {
  let client;
  try {
    client = await getClient();
  } catch (err) {
    throw new NoAttemptStarted(err);
  }

  const startAt = now();
  const base = fastAuditActivityIdFor(origin ?? url, startAt);
  const id = fresh ? `${base}:${randomSuffix()}` : base;
  const deadline = new Date(Math.min(startAt.getTime() + BACKSTOP_MS, requestEnd));

  let handle;
  let path = 'standalone';
  try {
    handle = await client.withDeadline(deadline, () =>
      client.activity.start(AUDIT_FAST_ACTIVITY_TYPE, {
        id,
        taskQueue: AUDIT_FAST_TASK_QUEUE,
        args: [url, { budgetMs: ACTIVITY_BUDGET_MS }],
        scheduleToStartTimeout: SCHEDULE_TO_START_MS,
        startToCloseTimeout: START_TO_CLOSE_MS,
        scheduleToCloseTimeout: SCHEDULE_TO_CLOSE_MS,
        heartbeatTimeout: AUDIT_FAST_HEARTBEAT_TIMEOUT_MS,
        retry: { maximumAttempts: MAXIMUM_ATTEMPTS },
        ...(fresh
          ? {}
          : { idConflictPolicy: 'USE_EXISTING', idReusePolicy: 'ALLOW_DUPLICATE_FAILED_ONLY' }),
      }),
    );
  } catch (err) {
    if (isGrpcDeadlineError(err)) throw failureAnswer(err);
    if (!isAlreadyStarted(err)) throw new NoAttemptStarted(err);
    handle = client.activity.getHandle(id);
    path = 'standalone-shared';
  }

  let audit;
  try {
    audit = await client.withDeadline(deadline, () => handle.result());
  } catch (err) {
    if (neverStarted(err)) throw new NoAttemptStarted(err);
    throw failureAnswer(err);
  }
  return withPath(audit, path, id);
}
