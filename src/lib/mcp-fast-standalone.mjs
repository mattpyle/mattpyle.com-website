import { randomUUID } from 'node:crypto';
import {
  AUDIT_FAST_ACTIVITY_TYPE,
  AUDIT_FAST_TASK_QUEUE,
  fastAuditActivityIdFor,
} from '@mattpyle/steward/agent-audit/deep-contract';
import { withDeadline } from './mcp-temporal.mjs';

const SCHEDULE_TO_START_MS = 8_000;

const START_TO_CLOSE_MS = 40_000;

const ACTIVITY_BUDGET_MS = 30_000;

const MAXIMUM_ATTEMPTS = 2;

const FALLBACK_FLOOR_MS = 10_000;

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
      const audit = await withDeadline(
        standalone({ url, fresh, origin, getClient, now, randomSuffix }),
        budgetMs,
        'the audit worker',
      );
      return audit;
    } catch (err) {
      log({
        path: '/mcp',
        outcome: 'fast-audit-fallback',
        reason: describeFailure(err),
      });
      const spent = now().getTime() - startedAt;
      const remaining = Math.max(FALLBACK_FLOOR_MS, budgetMs - spent);
      return withPath(await runInFunction(url, remaining), 'function');
    }
  };
}

async function standalone({ url, fresh, origin, getClient, now, randomSuffix }) {
  const client = await getClient();
  const base = fastAuditActivityIdFor(origin ?? url, now());
  const id = fresh ? `${base}:${randomSuffix()}` : base;

  let handle;
  let path = 'standalone';
  try {
    handle = await client.activity.start(AUDIT_FAST_ACTIVITY_TYPE, {
      id,
      taskQueue: AUDIT_FAST_TASK_QUEUE,
      args: [url, { budgetMs: ACTIVITY_BUDGET_MS }],
      scheduleToStartTimeout: SCHEDULE_TO_START_MS,
      startToCloseTimeout: START_TO_CLOSE_MS,
      retry: { maximumAttempts: MAXIMUM_ATTEMPTS },
      ...(fresh
        ? {}
        : { idConflictPolicy: 'USE_EXISTING', idReusePolicy: 'ALLOW_DUPLICATE_FAILED_ONLY' }),
    });
  } catch (err) {
    if (!isAlreadyStarted(err)) throw err;
    handle = client.activity.getHandle(id);
    path = 'standalone-shared';
  }

  return withPath(await handle.result(), path, id);
}
