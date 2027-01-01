import { createHmac } from 'node:crypto';
import { isIPv4, isIPv6 } from 'node:net';
import { counterDay, readStoreConfig } from './agent-hits.mjs';
import { onePerFetch, visitsBudgetFor } from './store-budget.mjs';

export const KEY_VERSION = 'v1';

export const DEFAULT_PER_CALLER = 10;
export const DEFAULT_WINDOW_SECONDS = 3600;
export const DEFAULT_GLOBAL_PER_DAY = 500;

export const DEFAULT_DEEP_PER_CALLER = 2;
export const DEFAULT_DEEP_GLOBAL_PER_DAY = 10;

export const FREE_REUSES_PER_DAY = 5;

export const DEFAULT_SESSION_PER_CALLER = 3;
export const DEFAULT_SESSION_GLOBAL_PER_DAY = 20;

export const DEFAULT_OWN_SESSION_PER_CALLER = 28;
export const DEFAULT_OWN_SESSION_GLOBAL_PER_DAY = 30;

export const DEFAULT_READ_PER_CALLER = 60;
export const DEFAULT_READ_WINDOW_SECONDS = 60;

export const DEFAULT_CANCEL_PER_CALLER = 10;
export const DEFAULT_CANCEL_WINDOW_SECONDS = 60;

const STORE_TIMEOUT_MS = 1500;

const READ_STORE_TIMEOUT_MS = 500;

const INFRASTRUCTURE_RETRY_SECONDS = 60;

export const MAX_COUNTERS_IN_MEMORY = 5_000;

const countersInMemoryFor = onePerFetch(() => /** @type {Map<string, number>} */ (new Map()));

/**
 * @param {Map<string, number>} counters
 * @param {string} key
 * @param {number} used
 */
function keepInMemory(counters, key, used) {
  counters.delete(key);
  counters.set(key, used);
  if (counters.size > MAX_COUNTERS_IN_MEMORY) counters.delete(counters.keys().next().value);
  return used;
}

const TIERS = Object.freeze({
  fast: {
    limits: {
      perCaller: ['MCP_AUDIT_RATE_PER_CALLER', DEFAULT_PER_CALLER],
      windowSeconds: ['MCP_AUDIT_RATE_WINDOW_SECONDS', DEFAULT_WINDOW_SECONDS],
      globalPerDay: ['MCP_AUDIT_RATE_GLOBAL_PER_DAY', DEFAULT_GLOBAL_PER_DAY],
    },
    window: 'fixed',
    callerPrefix: 'caller',
    globalPrefix: 'global',
    unit: 'audits',
    onFailure: 'refuse',
    storeTimeoutMs: STORE_TIMEOUT_MS,
  },
  deep: {
    limits: {
      perCaller: ['MCP_DEEP_RATE_PER_CALLER', DEFAULT_DEEP_PER_CALLER],
      globalPerDay: ['MCP_DEEP_RATE_GLOBAL_PER_DAY', DEFAULT_DEEP_GLOBAL_PER_DAY],
    },
    window: 'utc-day',
    callerPrefix: 'deep:caller',
    globalPrefix: 'deep:global',
    reusePrefix: 'deep:reuse',
    unit: 'deep audits',
    onFailure: 'refuse',
    storeTimeoutMs: STORE_TIMEOUT_MS,
  },
  session: {
    limits: {
      perCaller: ['A2A_SESSION_RATE_PER_CALLER', DEFAULT_SESSION_PER_CALLER],
      globalPerDay: ['A2A_SESSION_RATE_GLOBAL_PER_DAY', DEFAULT_SESSION_GLOBAL_PER_DAY],
    },
    window: 'utc-day',
    callerPrefix: 'session:caller',
    globalPrefix: 'session:global',
    reusePrefix: 'session:reuse',
    unit: 'consultant sessions',
    onFailure: 'refuse',
    storeTimeoutMs: STORE_TIMEOUT_MS,
  },
  'own-session': {
    limits: {
      perCaller: ['A2A_OWN_SESSION_RATE_PER_CALLER', DEFAULT_OWN_SESSION_PER_CALLER],
      globalPerDay: ['A2A_OWN_SESSION_RATE_GLOBAL_PER_DAY', DEFAULT_OWN_SESSION_GLOBAL_PER_DAY],
    },
    window: 'utc-day',
    callerPrefix: 'own-session:caller',
    globalPrefix: 'own-session:global',
    reusePrefix: 'own-session:reuse',
    unit: "of Steward's own consultant sessions",
    onFailure: 'refuse',
    storeTimeoutMs: STORE_TIMEOUT_MS,
  },
  read: {
    limits: {
      perCaller: ['MCP_READ_RATE_PER_CALLER', DEFAULT_READ_PER_CALLER],
      windowSeconds: ['MCP_READ_RATE_WINDOW_SECONDS', DEFAULT_READ_WINDOW_SECONDS],
    },
    window: 'fixed',
    callerPrefix: 'read:caller',
    globalPrefix: null,
    callerReason: 'this caller is reading too fast',
    onFailure: 'allow',
    storeTimeoutMs: READ_STORE_TIMEOUT_MS,
  },
  cancel: {
    limits: {
      perCaller: ['A2A_CANCEL_RATE_PER_CALLER', DEFAULT_CANCEL_PER_CALLER],
      windowSeconds: ['A2A_CANCEL_RATE_WINDOW_SECONDS', DEFAULT_CANCEL_WINDOW_SECONDS],
    },
    window: 'fixed',
    callerPrefix: 'cancel:caller',
    globalPrefix: null,
    callerReason: 'this caller is canceling too fast',
    onFailure: 'allow',
    storeTimeoutMs: READ_STORE_TIMEOUT_MS,
  },
});

/**
 * @param {{ limits: Record<string, [string, number]> }} spec
 * @param {Record<string, string | undefined>} env
 * @returns {Record<string, number>}
 */
function limitsFor(spec, env) {
  const positive = (raw, fallback) => {
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
  };
  return Object.fromEntries(
    Object.entries(spec.limits).map(([name, [variable, fallback]]) => [name, positive(env[variable], fallback)])
  );
}

function keyFor(prefix, ...parts) {
  return ['mcp', KEY_VERSION, prefix, ...parts].join(':');
}

/**
 * @param {Record<string, string | undefined>} env
 * @returns {{ perCaller: number, windowSeconds: number, globalPerDay: number }}
 */
export function readLimits(env) {
  return limitsFor(TIERS.fast, env);
}

/**
 * @param {Record<string, string | undefined>} env
 * @returns {{ perCaller: number, globalPerDay: number }}
 */
export function readDeepLimits(env) {
  return limitsFor(TIERS.deep, env);
}

/**
 * @param {Record<string, string | undefined>} env
 * @returns {{ perCaller: number, globalPerDay: number }}
 */
export function readSessionLimits(env) {
  return limitsFor(TIERS.session, env);
}

/**
 * @param {Record<string, string | undefined>} env
 * @returns {{ perCaller: number, windowSeconds: number }}
 */
export function readReadLimits(env) {
  return limitsFor(TIERS.read, env);
}

/**
 * @param {Headers} headers
 * @returns {string | null}
 */
export function clientIpFrom(headers) {
  const real = headers.get('x-real-ip')?.trim();
  if (real) return real;
  const forwarded = headers.get('x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }
  return null;
}

/**
 * @param {string} ip
 * @param {string} secret
 * @returns {string}
 */
export function callerHash(ip, secret) {
  return createHmac('sha256', secret).update(`mcp-audit:${callerKeyMaterial(ip)}`).digest('hex').slice(0, 32);
}

const BRACKETED_WITH_OPTIONAL_PORT = /^\[([^\]]+)\](?::\d+)?$/;
const IPV6_GROUP_COUNT = 8;
const NETWORK_GROUP_COUNT = 4;

/**
 * @param {string} text
 * @returns {number[] | null}
 */
function ipv6Groups(text) {
  const hextetsOf = (part) => {
    if (part === '') return [];
    return part.split(':').flatMap((piece) => {
      if (isIPv4(piece)) {
        const [a, b, c, d] = piece.split('.').map(Number);
        return [(a << 8) | b, (c << 8) | d];
      }
      return [parseInt(piece, 16)];
    });
  };
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = hextetsOf(halves[0]);
  const tail = halves.length === 2 ? hextetsOf(halves[1]) : [];
  const zeros = IPV6_GROUP_COUNT - head.length - tail.length;
  if (zeros < 0 || (halves.length === 1 && zeros !== 0)) return null;
  const groups = [...head, ...Array(halves.length === 2 ? zeros : 0).fill(0), ...tail];
  if (groups.length !== IPV6_GROUP_COUNT || groups.some((group) => !Number.isInteger(group))) return null;
  return groups;
}

/**
 * @param {number[]} groups
 * @returns {boolean}
 */
function isIpv4Mapped(groups) {
  return groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
}

/**
 * @param {string} ip
 * @returns {string}
 */
export function callerKeyMaterial(ip) {
  if (typeof ip !== 'string' || isIPv4(ip)) return ip;
  const unbracketed = ip.match(BRACKETED_WITH_OPTIONAL_PORT)?.[1] ?? ip;
  const withoutZone = unbracketed.split('%')[0];
  if (!isIPv6(withoutZone)) return ip;
  const groups = ipv6Groups(withoutZone.toLowerCase());
  if (groups === null) return ip;
  if (isIpv4Mapped(groups)) {
    return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join('.');
  }
  const network = groups.slice(0, NETWORK_GROUP_COUNT).map((group) => group.toString(16).padStart(4, '0'));
  return `${network.join(':')}::/64`;
}

/**
 * @param {Date} now
 * @param {number} windowSeconds
 */
export function windowFor(now, windowSeconds) {
  const epochSeconds = Math.floor(now.getTime() / 1000);
  const index = Math.floor(epochSeconds / windowSeconds);
  const secondsRemaining = windowSeconds - (epochSeconds % windowSeconds);
  return { index, secondsRemaining };
}

export function utcDayFor(now) {
  const day = now.toISOString().slice(0, 10);
  const endOfDay = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return { day, secondsRemaining: Math.ceil((endOfDay - now.getTime()) / 1000) };
}

export function callerKeyFor(hash, windowIndex) {
  return keyFor(TIERS.fast.callerPrefix, hash, windowIndex);
}

export function globalKeyFor(day) {
  return keyFor(TIERS.fast.globalPrefix, day);
}

export function deepCallerKeyFor(hash, day) {
  return keyFor(TIERS.deep.callerPrefix, hash, day);
}

export function deepGlobalKeyFor(day) {
  return keyFor(TIERS.deep.globalPrefix, day);
}

export function sessionCallerKeyFor(hash, day) {
  return keyFor(TIERS.session.callerPrefix, hash, day);
}

export function sessionGlobalKeyFor(day) {
  return keyFor(TIERS.session.globalPrefix, day);
}

export function readCallerKeyFor(hash, windowIndex) {
  return keyFor(TIERS.read.callerPrefix, hash, windowIndex);
}

/**
 * @param {string} key
 * @param {number} ttlSeconds
 * @returns {string[][]}
 */
export function counterCommands(key, ttlSeconds) {
  return [
    ['INCR', key],
    ['EXPIRE', key, String(ttlSeconds)],
  ];
}

async function pipeline(store, fetchImpl, commands, timeoutMs) {
  const response = await fetchImpl(`${store.url}/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${store.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(commands),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`store returned ${response.status}`);
  return response.json();
}

async function increment(store, fetchImpl, key, ttlSeconds, timeoutMs) {
  const body = await pipeline(store, fetchImpl, counterCommands(key, ttlSeconds), timeoutMs);
  if (!Array.isArray(body) || body.length === 0) throw new Error('store returned an unexpected body');
  const [incr] = body;
  if (incr?.error) throw new Error(`store refused INCR: ${incr.error}`);
  const used = Number(incr?.result);
  if (!Number.isInteger(used) || used < 1) throw new Error('store returned no count');
  return used;
}

/**
 * @param {{ ip: string | null, tier?: 'fast' | 'deep' | 'session' | 'own-session' | 'read' | 'cancel', env?: Record<string, string | undefined>, now?: Date, fetchImpl?: typeof fetch, }} input
 * @returns {Promise<{ allowed: true, tier: string, caller?: { used: number, limit: number }, global?: { used: number, limit: number }, callerHash?: string, day?: string, charged?: { key: string, ttlSeconds: number }[], reuse?: { key: string, ttlSeconds: number }, counted?: false, scope?: string, reason?: string } | { allowed: false, tier: string, scope: string, reason: string, retryAfterSeconds: number, used?: number, limit?: number, caller?: { used: number, limit: number }, callerHash?: string, day?: string }>}
 */
export async function checkRateLimit({
  ip,
  tier = 'fast',
  env = process.env,
  now = new Date(),
  fetchImpl = fetch,
}) {
  const spec = Object.hasOwn(TIERS, tier) ? TIERS[tier] : TIERS.fast;
  const limits = limitsFor(spec, env);
  const secret = env.MCP_AUDIT_RATE_SECRET;

  const uncounted = (scope, reason) =>
    spec.onFailure === 'allow'
      ? { allowed: true, tier, counted: false, scope, reason }
      : { allowed: false, tier, scope, reason, retryAfterSeconds: INFRASTRUCTURE_RETRY_SECONDS };

  if (!secret) {
    return uncounted('config', 'the endpoint has no rate-limit secret configured, so it cannot tell callers apart');
  }
  const store = readStoreConfig(env);
  if (!store) return uncounted('store', 'the endpoint has no rate-limit store configured');
  if (!ip) return uncounted('caller-unknown', 'the request carried no client address, so it cannot be rate limited');

  const day = utcDayFor(now);
  const hash = callerHash(ip, secret);
  const daily = spec.window === 'utc-day';
  const window = daily ? day : windowFor(now, limits.windowSeconds);
  const callerKey = keyFor(spec.callerPrefix, hash, daily ? day.day : window.index);
  const unit = spec.unit;
  const per = daily ? 'today' : 'in the current window';
  const dayOfCharge = spec.reusePrefix ? { day: day.day } : {};
  const globalKey = spec.globalPrefix === null ? null : keyFor(spec.globalPrefix, day.day);

  const counters = countersInMemoryFor(fetchImpl);
  const visitsBudget = visitsBudgetFor(fetchImpl);
  const drawsOnVisits = spec.onFailure === 'allow';
  const countsCallersInMemory =
    globalKey === null ? drawsOnVisits && visitsBudget.isSpent(counterDay(now)) : counters.has(globalKey);

  const countUse = async (key, ttlSeconds, limit, { inMemory = false } = {}) => {
    if (inMemory || counters.has(key)) return keepInMemory(counters, key, (counters.get(key) ?? 0) + 1);
    if (drawsOnVisits) visitsBudget.owe(counterCommands(key, ttlSeconds).length);
    const used = await increment(store, fetchImpl, key, ttlSeconds, spec.storeTimeoutMs);
    return used > limit ? keepInMemory(counters, key, used) : used;
  };

  try {
    const callerUsed = await countUse(callerKey, window.secondsRemaining, limits.perCaller, {
      inMemory: countsCallersInMemory,
    });
    const caller = { used: callerUsed, limit: limits.perCaller };
    if (callerUsed > limits.perCaller) {
      return {
        allowed: false,
        tier,
        scope: 'caller',
        reason: spec.callerReason ?? `this caller has used ${limits.perCaller} ${unit} ${per}`,
        retryAfterSeconds: window.secondsRemaining,
        used: callerUsed,
        limit: limits.perCaller,
        caller,
        callerHash: hash,
        ...dayOfCharge,
      };
    }

    if (globalKey === null) {
      return { allowed: true, tier, caller };
    }

    const globalUsed = await countUse(globalKey, day.secondsRemaining, limits.globalPerDay);
    if (globalUsed > limits.globalPerDay) {
      return {
        allowed: false,
        tier,
        scope: 'global',
        reason: `this endpoint has run ${limits.globalPerDay} ${unit} today`,
        retryAfterSeconds: day.secondsRemaining,
        used: globalUsed,
        limit: limits.globalPerDay,
        caller,
        callerHash: hash,
        ...dayOfCharge,
      };
    }

    return {
      allowed: true,
      tier,
      caller,
      global: { used: globalUsed, limit: limits.globalPerDay },
      callerHash: hash,
      ...dayOfCharge,
      charged: [
        { key: callerKey, ttlSeconds: window.secondsRemaining },
        { key: globalKey, ttlSeconds: day.secondsRemaining },
      ],
      ...(spec.reusePrefix
        ? { reuse: { key: keyFor(spec.reusePrefix, hash, day.day), ttlSeconds: day.secondsRemaining } }
        : {}),
    };
  } catch (error) {
    return uncounted(
      'store',
      `the rate-limit store could not be reached: ${error instanceof Error ? error.name : 'error'}`
    );
  }
}

/**
 * @param {{ key: string, ttlSeconds: number }[]} charged
 * @returns {string[][]}
 */
export function refundCommands(charged) {
  return charged.flatMap(({ key, ttlSeconds }) => [
    ['DECR', key],
    ['EXPIRE', key, String(ttlSeconds)],
  ]);
}

/**
 * @param {{ charged: { key: string, ttlSeconds: number }[], reuse: { key: string, ttlSeconds: number }, env?: Record<string, string | undefined>, fetchImpl?: typeof fetch }} input
 * @returns {Promise<'refunded' | 'capped'>}
 */
export async function refundReusedStart({ charged, reuse, env = process.env, fetchImpl = fetch }) {
  const store = readStoreConfig(env);
  if (!store) throw new Error('the endpoint has no rate-limit store configured');
  const reuses = await increment(store, fetchImpl, reuse.key, reuse.ttlSeconds, STORE_TIMEOUT_MS);
  if (reuses > FREE_REUSES_PER_DAY) return 'capped';
  const body = await pipeline(store, fetchImpl, refundCommands(charged), STORE_TIMEOUT_MS);
  if (!Array.isArray(body) || body.some((reply) => reply?.error)) throw new Error('the store refused the refund');
  countersInMemoryFor(fetchImpl).clear();
  return 'refunded';
}

/**
 * @param {{ charged?: { key: string, ttlSeconds: number }[], reuse?: { key: string, ttlSeconds: number } }} verdict
 * @returns {Promise<'refunded' | 'capped'>}
 */
export function refundReusedVerdict(verdict) {
  if (!verdict.reuse) throw new Error('the verdict names no reuse counter');
  return refundReusedStart({ charged: verdict.charged ?? [], reuse: verdict.reuse });
}
