import {
  ActivityExecutionAlreadyStartedError,
  ActivityExecutionFailedError,
  TimeoutFailure,
  isGrpcCancelledError,
  isGrpcDeadlineError,
  type ActivityOptions,
  type Client,
} from '@temporalio/client';

const AUDIT_ACTIVITY_TYPE = 'auditSiteFast';
const AUDIT_TASK_QUEUE = 'steward-audit-fast';
const AUDIT_BUDGET_MS = 30_000;
const SCHEDULE_TO_START_MS = 8_000;
const START_TO_CLOSE_MS = 36_000;
const SCHEDULE_TO_CLOSE_MS = 38_000;
const HEARTBEAT_TIMEOUT_MS = 15_000;
const WAIT_MS = 40_000;

export type DirectAuditOutcome =
  | { outcome: 'audited'; data: unknown }
  | { outcome: 'failed'; cause: unknown }
  | { outcome: 'never-started'; cause: unknown };

export type DirectAudit = (origin: string, signal: AbortSignal) => Promise<DirectAuditOutcome>;

type AuditClient = Pick<Client, 'withDeadline' | 'withAbortSignal'> & {
  activity: Pick<Client['activity'], 'start' | 'getHandle'>;
};

// platform: an options object that differs from the site's would apply to a visitor who joins this audit, so a test holds the two equal.
function startOptions(origin: string, at: Date): ActivityOptions {
  return {
    id: `audit:${origin}:${at.toISOString().slice(0, 13)}`,
    taskQueue: AUDIT_TASK_QUEUE,
    args: [origin, { budgetMs: AUDIT_BUDGET_MS }],
    scheduleToStartTimeout: SCHEDULE_TO_START_MS,
    startToCloseTimeout: START_TO_CLOSE_MS,
    scheduleToCloseTimeout: SCHEDULE_TO_CLOSE_MS,
    heartbeatTimeout: HEARTBEAT_TIMEOUT_MS,
    retry: { maximumAttempts: 1 },
    idConflictPolicy: 'USE_EXISTING',
    idReusePolicy: 'ALLOW_DUPLICATE_FAILED_ONLY',
  };
}

const neverStarted = (err: ActivityExecutionFailedError) =>
  err.cause instanceof TimeoutFailure && err.cause.timeoutType === 'SCHEDULE_TO_START';

export function directAuditOn(client: AuditClient, now: () => Date = () => new Date()): DirectAudit {
  return async (origin, signal) => {
    const at = now();
    const options = startOptions(origin, at);
    const bounded = <R>(call: () => Promise<R>) =>
      client.withDeadline(new Date(at.getTime() + WAIT_MS), () => client.withAbortSignal(signal, call));

    let handle;
    try {
      handle = await bounded(() => client.activity.start(AUDIT_ACTIVITY_TYPE, options));
    } catch (err) {
      if (isGrpcDeadlineError(err) || isGrpcCancelledError(err)) throw err;
      if (!(err instanceof ActivityExecutionAlreadyStartedError)) return { outcome: 'never-started', cause: err };
      handle = client.activity.getHandle(options.id);
    }

    const started = handle;
    try {
      return { outcome: 'audited', data: await bounded(() => started.result()) };
    } catch (err) {
      if (!(err instanceof ActivityExecutionFailedError)) throw err;
      return { outcome: neverStarted(err) ? 'never-started' : 'failed', cause: err };
    }
  };
}
