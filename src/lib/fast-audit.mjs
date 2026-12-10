import { runFastAudit } from '@mattpyle/steward/agent-audit/fast';
import { createFastAuditRunner, withPath } from './mcp-fast-standalone.mjs';
import { getClient, readTemporalConfig } from './mcp-temporal.mjs';

export const AUDIT_BUDGET_MS = 45_000;

export const VERCEL_FUNCTION_LIMIT_SECONDS = 300;

export const TEMPORAL_ENABLED = readTemporalConfig() !== null;

/**
 * @param {{ log?: (fields: Record<string, string | number>) => void }} options
 */
export function createSiteFastAudit({ log = () => {} } = {}) {
  const inFunction = (url, budgetMs = AUDIT_BUDGET_MS) =>
    runFastAudit(url, { policy: { totalBudgetMs: budgetMs } });

  if (!TEMPORAL_ENABLED) {
    return async (url) => withPath(await inFunction(url), 'function');
  }

  return createFastAuditRunner({
    getClient,
    runInFunction: inFunction,
    budgetMs: AUDIT_BUDGET_MS,
    log,
  });
}
