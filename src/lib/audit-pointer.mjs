import { counterDay, readStoreConfig } from './agent-hits.mjs';
import { savedAuditsBudgetFor } from './store-budget.mjs';

export const POINTER_TTL_SECONDS = 90 * 24 * 60 * 60;

const STORE_TIMEOUT_MS = 1500;

export function pointerKeyFor(origin) {
  return `audit:last:${origin}`;
}

async function pipeline(store, fetchImpl, commands) {
  const response = await fetchImpl(`${store.url}/pipeline`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${store.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands),
    signal: AbortSignal.timeout(STORE_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`store returned ${response.status}`);
  const body = await response.json();
  if (!Array.isArray(body)) throw new Error('store returned an unexpected body');
  return body;
}

export const ACTIVITY_ID_POINTERS_GONE_BY = '2027-03-09';

/**
 * @param {{ origin: string, report: unknown, env?: Record<string, string | undefined>, fetchImpl?: typeof fetch }} input
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
export async function writePointer({ origin, report, env = process.env, fetchImpl = fetch }) {
  const store = readStoreConfig(env);
  if (!store) return { ok: false, reason: 'no-store' };
  try {
    await pipeline(store, fetchImpl, [
      ['SET', pointerKeyFor(origin), JSON.stringify({ v: 1, report }), 'EX', String(POINTER_TTL_SECONDS)],
    ]);
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.name : 'error' };
  }
}

/**
 * @param {{ runKey: string, audit: unknown, env?: Record<string, string | undefined>, fetchImpl?: typeof fetch }} input
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
export function writeRunPointer({ runKey, audit, env = process.env, fetchImpl = fetch }) {
  return writePointer({ origin: runKey, report: audit, env, fetchImpl });
}

/**
 * @param {{ origin: string, env?: Record<string, string | undefined>, fetchImpl?: typeof fetch }} input
 * @returns {Promise<{ activityId?: string, report?: unknown } | null>}
 */
export async function readPointer({ origin, env = process.env, fetchImpl = fetch }) {
  const store = readStoreConfig(env);
  if (!store) return null;
  const budget = savedAuditsBudgetFor(fetchImpl);
  const day = counterDay(new Date());
  if (budget.isSpent(day)) return null;
  budget.owe(1);
  const bill = budget.bill(day);
  let charged;
  try {
    const [entry, increment] = await pipeline(store, fetchImpl, [['GET', pointerKeyFor(origin)], ...bill.commands]);
    charged = increment?.result;
    const raw = entry?.result;
    if (typeof raw !== 'string' || raw.length === 0) return null;
    const envelope = JSON.parse(raw);
    if (!envelope || envelope.v !== 1) return null;
    if (typeof envelope.activityId === 'string') return { activityId: envelope.activityId };
    if (envelope.report) return { report: envelope.report };
    return null;
  } catch {
    return null;
  } finally {
    bill.settle(charged);
  }
}
