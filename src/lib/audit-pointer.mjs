import { readStoreConfig } from './agent-hits.mjs';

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

/**
 * @param {{ origin: string, activityId?: string, report?: unknown, env?: Record<string, string | undefined>, fetchImpl?: typeof fetch }} input
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
export async function writePointer({ origin, activityId, report, env = process.env, fetchImpl = fetch }) {
  const store = readStoreConfig(env);
  if (!store) return { ok: false, reason: 'no-store' };
  const envelope = activityId ? { v: 1, activityId } : { v: 1, report };
  try {
    await pipeline(store, fetchImpl, [
      ['SET', pointerKeyFor(origin), JSON.stringify(envelope), 'EX', String(POINTER_TTL_SECONDS)],
    ]);
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.name : 'error' };
  }
}

const ACTIVITY_PATHS = ['standalone', 'standalone-shared'];

/**
 * @param {{ runKey: string, audit: { tool?: { path?: unknown, activityId?: unknown } }, env?: Record<string, string | undefined> }} input
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
export function writeRunPointer({ runKey, audit, env = process.env }) {
  const activityId = audit.tool?.activityId;
  const onActivity = typeof activityId === 'string' && activityId !== '' && ACTIVITY_PATHS.includes(String(audit.tool?.path));
  return onActivity
    ? writePointer({ origin: runKey, activityId, env })
    : writePointer({ origin: runKey, report: audit, env });
}

/**
 * @param {{ origin: string, env?: Record<string, string | undefined>, fetchImpl?: typeof fetch }} input
 * @returns {Promise<{ activityId?: string, report?: unknown } | null>}
 */
export async function readPointer({ origin, env = process.env, fetchImpl = fetch }) {
  const store = readStoreConfig(env);
  if (!store) return null;
  try {
    const [entry] = await pipeline(store, fetchImpl, [['GET', pointerKeyFor(origin)]]);
    const raw = entry?.result;
    if (typeof raw !== 'string' || raw.length === 0) return null;
    const envelope = JSON.parse(raw);
    if (!envelope || envelope.v !== 1) return null;
    if (typeof envelope.activityId === 'string') return { activityId: envelope.activityId };
    if (envelope.report) return { report: envelope.report };
    return null;
  } catch {
    return null;
  }
}
