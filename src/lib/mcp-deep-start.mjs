import { originFor } from './mcp-audit-server.mjs';
import { derivedDeepWorkflowId } from './mcp-temporal.mjs';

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

/** @returns {Promise<string>} */
export async function refunded(refund, verdict) {
  if (!verdict.charged || verdict.charged.length === 0 || !verdict.reuse) return 'none';
  try {
    return await refund(verdict);
  } catch {
    return 'failed';
  }
}

/**
 * @param {{ callerHash?: string, day?: string }} verdict
 * @param {{ href: string, key?: string } | undefined} call
 * @returns {{ callerHash: string, href: string, key?: string, day?: string } | undefined}
 */
export function derivationFor(verdict, call) {
  if (!call || typeof verdict.callerHash !== 'string') return undefined;
  if (typeof call.key === 'string') return { callerHash: verdict.callerHash, href: call.href, key: call.key };
  if (typeof verdict.day === 'string') return { callerHash: verdict.callerHash, href: call.href, day: verdict.day };
  return undefined;
}

/**
 * @param {{ verdict: { callerHash?: string, day?: string, charged?: { key: string, ttlSeconds: number }[], reuse?: { key: string, ttlSeconds: number } }, start: Function, refund: (verdict: object) => Promise<string>, onStart?: (outcome: string, refund: string) => void }} input
 * @returns {(origin: string, url: string, call?: { href: string, key?: string }) => Promise<{ workflowId: string, reused?: true }>}
 */
export function chargedDeepStart({ verdict, start, refund, onStart = () => {} }) {
  return async (origin, url, call) => {
    const derived = derivationFor(verdict, call);
    const started = await start(origin, url, derived);
    if (started.reused) {
      onStart('reused', await refunded(refund, verdict));
    } else {
      onStart(!derived ? 'started' : derived.key === undefined ? 'started-auto' : 'started-keyed', 'none');
    }
    return started;
  };
}

/**
 * @param {{ verdict: { scope?: string, caller?: { used: number, limit: number }, callerHash?: string, day?: string }, call: { url: string, key?: string } | null, normaliseTarget: (input: string) => { origin: string, url: URL }, find: (workflowId: string) => Promise<boolean>, onStart?: (outcome: string, refund: string) => void }} input
 * @returns {Promise<null | (() => Promise<{ workflowId: string, reused: true }>)>}
 */
export async function overCapDeepStart({ verdict, call, normaliseTarget, find, onStart = () => {} }) {
  if (!mayLookUpOverCap(verdict) || !call) return null;

  let workflowId;
  try {
    const origin = originFor(call.url, normaliseTarget);
    const derived = derivationFor(verdict, { href: normaliseTarget(call.url).url.href, key: call.key });
    workflowId = derived ? derivedDeepWorkflowId(origin, derived) : null;
  } catch {
    return null;
  }
  if (!workflowId) return null;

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
