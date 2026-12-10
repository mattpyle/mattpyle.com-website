import { keyedDeepCallFrom, originFor } from './mcp-audit-server.mjs';
import { keyedDeepWorkflowId } from './mcp-temporal.mjs';

export const OVER_CAP_LOOKUP_SLACK = 2;

const OVER_CAP_LOOKUP_SCOPES = Object.freeze(['caller', 'global']);

/**
 * @param {{ scope?: string, caller?: { used: number, limit: number }, callerHash?: string }} verdict
 * @returns {boolean}
 */
export function mayLookUpOverCap(verdict) {
  return (
    OVER_CAP_LOOKUP_SCOPES.includes(verdict.scope ?? '') &&
    typeof verdict.callerHash === 'string' &&
    Number.isInteger(verdict.caller?.used) &&
    verdict.caller.used <= verdict.caller.limit + OVER_CAP_LOOKUP_SLACK
  );
}

async function refunded(refund, verdict) {
  if (!verdict.charged || verdict.charged.length === 0 || !verdict.reuse) return 'none';
  try {
    return await refund(verdict);
  } catch {
    return 'failed';
  }
}

/**
 * @param {{ verdict: { callerHash?: string, charged?: { key: string, ttlSeconds: number }[], reuse?: { key: string, ttlSeconds: number } }, start: Function, refund: (verdict: object) => Promise<string>, onStart?: (outcome: string, refund: string) => void }} input
 * @returns {(origin: string, url: string, keyed?: { key: string, href: string }) => Promise<{ workflowId: string, reused?: true }>}
 */
export function chargedDeepStart({ verdict, start, refund, onStart = () => {} }) {
  return async (origin, url, keyed) => {
    const withCaller = keyed && verdict.callerHash ? { ...keyed, callerHash: verdict.callerHash } : undefined;
    const started = await start(origin, url, withCaller);
    if (started.reused) {
      onStart('reused', await refunded(refund, verdict));
    } else {
      onStart(withCaller ? 'started-keyed' : 'started', 'none');
    }
    return started;
  };
}

/**
 * @param {{ verdict: { scope?: string, caller?: { used: number, limit: number }, callerHash?: string }, body: unknown, normaliseTarget: (input: string) => { origin: string, url: URL }, find: (workflowId: string) => Promise<boolean>, onStart?: (outcome: string, refund: string) => void }} input
 * @returns {Promise<null | (() => Promise<{ workflowId: string, reused: true }>)>}
 */
export async function overCapDeepStart({ verdict, body, normaliseTarget, find, onStart = () => {} }) {
  if (!mayLookUpOverCap(verdict)) return null;
  const call = keyedDeepCallFrom(body);
  if (!call) return null;

  let workflowId;
  try {
    const origin = originFor(call.url, normaliseTarget);
    const href = normaliseTarget(call.url).url.href;
    workflowId = keyedDeepWorkflowId(origin, { callerHash: verdict.callerHash, href, key: call.key });
  } catch {
    return null;
  }

  let found;
  try {
    found = await find(workflowId);
  } catch {
    return null;
  }
  if (!found) return null;

  return async () => {
    onStart('reused-overcap', 'none');
    return { workflowId, reused: true };
  };
}
