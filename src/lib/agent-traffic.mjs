import {
  A2A_METHOD_VALUES,
  A2A_SKILL_VALUES,
  A2A_TIER_VALUES,
  CLOSED_DAYS_KEY,
  KEY_VERSION,
  KEY_VERSIONS,
  LEGACY_KEY_VERSION,
  MCP_METHODS,
  OTHER_MCP_METHOD,
  ROLLUP_LOCK_KEY,
  VERIFICATION_STATES,
  a2aKeyFor,
  clientNamesKeyFor,
  counterDay,
  dayKeyFor,
  daysKeyFor,
  isCounterMonth,
  mcpKeyFor,
  monthFieldFor,
  monthKeyFor,
  monthOf,
  monthsKeyFor,
  parseA2aField,
  parseHitField,
  parseMcpField,
  parseMonthField,
  parseSignerField,
  parseUnverifiedField,
  readStoreConfig,
  signersKeyFor,
  unverifiedKeyFor,
} from './agent-hits.mjs';
import { onePerFetch, visitsBudgetFor } from './store-budget.mjs';

const MS_PER_HOUR = 3_600_000;

export const WINDOW_HOURS = Object.freeze({ day: 24, week: 168, month: 720 });

export const MAX_TABLE_ROWS = 25;

/** @param {Date} date */
export function epochHour(date) {
  return Math.floor(date.getTime() / MS_PER_HOUR);
}

/** @param {number} hour */
export function hourStart(hour) {
  return new Date(hour * MS_PER_HOUR);
}

/**
 * @param {string} day
 * @param {string} hour
 */
export function bucketHour(day, hour) {
  const parsed = Date.parse(`${day}T${hour}:00:00.000Z`);
  return Number.isFinite(parsed) ? Math.floor(parsed / MS_PER_HOUR) : null;
}

/**
 * @param {Array<{ day: string, fields: Record<string, string | number>, version?: string }>} dayHashes
 * @returns {Array<{ hour: number, event: string, family: string, path: string, verification: string, count: number }>}
 */
export function flattenDayHashes(dayHashes) {
  const rows = [];
  for (const { day, fields, version = KEY_VERSION } of dayHashes) {
    for (const [field, rawCount] of Object.entries(fields ?? {})) {
      const parsed = parseHitField(field, version);
      if (!parsed) continue;
      const hour = bucketHour(day, parsed.hour);
      if (hour === null) continue;
      const count = Number(rawCount);
      if (!Number.isFinite(count) || count <= 0) continue;
      const { event, family, path, verification } = parsed;
      rows.push({ hour, event, family, path, verification, count });
    }
  }
  return rows;
}

/**
 * @param {Array<{ month: string, fields: Record<string, string | number>, version?: string }>} monthHashes
 * @returns {Array<{ hour: null, event: string, family: string, path: string, verification: string, count: number }>}
 */
export function flattenMonthHashes(monthHashes) {
  const rows = [];
  for (const { fields, version = KEY_VERSION } of monthHashes ?? []) {
    for (const [field, rawCount] of Object.entries(fields ?? {})) {
      const parsed = parseMonthField(field, version);
      if (!parsed) continue;
      const count = Number(rawCount);
      if (!Number.isFinite(count) || count <= 0) continue;
      const { event, family, path, verification } = parsed;
      rows.push({ hour: null, event, family, path, verification, count });
    }
  }
  return rows;
}

/**
 * @typedef {{ hour: number | null, event: string, family: string, path: string, verification: string, count: number, unnamedFamily?: string }} TrafficRow
 */

/**
 * @template {{ count: number }} T
 * @param {T[]} rows
 * @param {number} amount
 * @returns {{ taken: T[], left: T[] }}
 */
export function takeCount(rows, amount) {
  const taken = [];
  const left = [];
  let wanted = amount;
  for (const row of rows) {
    const count = Math.min(row.count, wanted);
    wanted -= count;
    if (count > 0) taken.push({ ...row, count });
    if (row.count > count) left.push({ ...row, count: row.count - count });
  }
  return { taken, left };
}

/**
 * @param {{ dayHashes?: Array<{ day: string, version?: string, fields: Record<string, string> }>, monthHashes?: Array<{ month: string, version?: string, fields: Record<string, string> }> }} read
 * @returns {TrafficRow[]}
 */
export function flattenTraffic({ dayHashes = [], monthHashes = [] } = {}) {
  return [...flattenDayHashes(dayHashes), ...flattenMonthHashes(monthHashes)];
}

/**
 * @param {Array<{ day: string, fields: Record<string, string | number> }>} signerHashes
 * @returns {Array<{ hour: number, host: string, count: number }>}
 */
export function flattenSignerHashes(signerHashes) {
  const rows = [];
  for (const { day, fields } of signerHashes ?? []) {
    for (const [field, rawCount] of Object.entries(fields ?? {})) {
      const parsed = parseSignerField(field);
      if (!parsed) continue;
      const hour = bucketHour(day, parsed.hour);
      if (hour === null) continue;
      const count = Number(rawCount);
      if (!Number.isFinite(count) || count <= 0) continue;
      rows.push({ hour, host: parsed.host, count });
    }
  }
  return rows;
}

/**
 * @param {Array<{ day: string, fields: Record<string, string | number> }>} unverifiedHashes
 * @returns {Array<{ hour: number, host: string, form: string, count: number }>}
 */
export function flattenUnverifiedHashes(unverifiedHashes) {
  const rows = [];
  for (const { day, fields } of unverifiedHashes ?? []) {
    for (const [field, rawCount] of Object.entries(fields ?? {})) {
      const parsed = parseUnverifiedField(field);
      if (!parsed) continue;
      const hour = bucketHour(day, parsed.hour);
      if (hour === null) continue;
      const count = Number(rawCount);
      if (!Number.isFinite(count) || count <= 0) continue;
      rows.push({ hour, host: parsed.host, form: parsed.form, count });
    }
  }
  return rows;
}

/**
 * @param {Array<{ day: string, fields: Record<string, string | number> }>} mcpHashes
 * @returns {Array<{ hour: number, kind: 'method', method: string, count: number, self?: true } | { hour: number, kind: 'client', name: string, protocolVersion: string, count: number, self?: true }>}
 */
export function flattenMcpHashes(mcpHashes) {
  const rows = [];
  for (const { day, fields } of mcpHashes ?? []) {
    for (const [field, rawCount] of Object.entries(fields ?? {})) {
      const parsed = parseMcpField(field);
      if (!parsed) continue;
      const hour = bucketHour(day, parsed.hour);
      if (hour === null) continue;
      const count = Number(rawCount);
      if (!Number.isFinite(count) || count <= 0) continue;
      const selfFlag = parsed.self ? { self: /** @type {true} */ (true) } : {};
      if (parsed.kind === 'method') rows.push({ hour, kind: 'method', method: parsed.method, count, ...selfFlag });
      else rows.push({ hour, kind: 'client', name: parsed.name, protocolVersion: parsed.protocolVersion, count, ...selfFlag });
    }
  }
  return rows;
}

/**
 * @param {Array<{ day: string, fields: Record<string, string | number> }>} a2aHashes
 * @returns {Array<{ hour: number, kind: 'method' | 'skill' | 'tier', value: string, count: number, self?: true }>}
 */
export function flattenA2aHashes(a2aHashes) {
  const rows = [];
  for (const { day, fields } of a2aHashes ?? []) {
    for (const [field, rawCount] of Object.entries(fields ?? {})) {
      const parsed = parseA2aField(field);
      if (!parsed) continue;
      const hour = bucketHour(day, parsed.hour);
      if (hour === null) continue;
      const count = Number(rawCount);
      if (!Number.isFinite(count) || count <= 0) continue;
      const selfFlag = parsed.self ? { self: /** @type {true} */ (true) } : {};
      rows.push({ hour, kind: parsed.kind, value: parsed.value, count, ...selfFlag });
    }
  }
  return rows;
}

/**
 * @param {number} nowHour
 * @param {number} hours
 */
export function windowStart(nowHour, hours) {
  return nowHour - (hours - 1);
}

/**
 * @param {{ hour: number | null }} row
 * @param {number} nowHour
 * @param {number} hours
 */
function inWindow(row, nowHour, hours) {
  return row.hour !== null && row.hour >= windowStart(nowHour, hours);
}

/**
 * @param {Array<{ hour: number | null, count: number }>} rows
 * @param {number} nowHour
 */
function windowTotals(rows, nowHour) {
  const totals = { total: 0, day: 0, week: 0, month: 0 };
  for (const row of rows) {
    totals.total += row.count;
    for (const [id, hours] of Object.entries(WINDOW_HOURS)) {
      if (inWindow(row, nowHour, hours)) totals[id] += row.count;
    }
  }
  return totals;
}

/**
 * @typedef {{ path?: string, family?: string, verification?: string, method?: string, name?: string, protocolVersion?: string, total: number, day: number, week: number, month: number, lastHour: number | null }} TallyRow
 */

/**
 * @param {Array<{ hour: number | null, count: number }>} rows
 * @param {(row: any) => Record<string, string>} identityOf
 * @param {number} nowHour
 * @param {(a: any, b: any) => number} [order]
 * @returns {{ rows: TallyRow[], omitted: number }}
 */
function tally(rows, identityOf, nowHour, order = () => 0) {
  /** @type {Map<string, any>} */
  const groups = new Map();
  for (const row of rows) {
    const identity = identityOf(row);
    const key = Object.values(identity).join('|');
    let group = groups.get(key);
    if (!group) {
      group = { ...identity, key, total: 0, day: 0, week: 0, month: 0, lastHour: row.hour };
      groups.set(key, group);
    }
    group.total += row.count;
    for (const [id, hours] of Object.entries(WINDOW_HOURS)) {
      if (inWindow(row, nowHour, hours)) group[id] += row.count;
    }
    if (row.hour !== null && (group.lastHour === null || row.hour > group.lastHour)) {
      group.lastHour = row.hour;
    }
  }

  const sorted = [...groups.values()]
    .sort((a, b) => order(a, b) || b.total - a.total || a.key.localeCompare(b.key))
    .map(({ key, ...group }) => group);
  return { rows: sorted.slice(0, MAX_TABLE_ROWS), omitted: Math.max(0, sorted.length - MAX_TABLE_ROWS) };
}

/**
 * @param {Array<{ hour: number | null, verification?: string, count: number }>} rows
 * @param {number} nowHour
 */
function verificationTotals(rows, nowHour) {
  return VERIFICATION_STATES.map((state) => ({
    state,
    ...windowTotals(
      rows.filter((row) => row.verification === state),
      nowHour
    ),
  }));
}

/**
 * @param {Array<{ hour: number | null, family: string, verification?: string, count: number, unnamedFamily?: string }>} rows
 * @param {number} nowHour
 * @returns {{ rows: Array<TallyRow & { recorded: number | null }>, omitted: number }}
 */
export function summarizeClients(rows, nowHour) {
  const keyOf = (/** @type {string} */ family, /** @type {string} */ verification) => `${family}|${verification}`;
  /** @type {Map<string, number>} */
  const recorded = new Map();
  for (const { family, unnamedFamily = family, verification = '', count } of rows) {
    const key = keyOf(unnamedFamily, verification);
    recorded.set(key, (recorded.get(key) ?? 0) + count);
  }
  const namedLater = new Set(rows.filter((row) => row.unnamedFamily).map((row) => keyOf(row.family, row.verification ?? '')));
  const { rows: clients, omitted } = tally(
    rows,
    ({ family, verification = '' }) => ({ family, verification }),
    nowHour,
    (a, b) => b.week - a.week || b.month - a.month
  );
  return {
    rows: clients.map((row) => {
      const key = keyOf(row.family ?? '', row.verification ?? '');
      return { ...row, recorded: namedLater.has(key) ? null : (recorded.get(key) ?? null) };
    }),
    omitted,
  };
}

/**
 * @param {Array<{ hour: number | null, event: string, family: string, path: string, count: number }>} rows
 * @param {Date} now
 */
export function summarizeTraffic(rows, now = new Date()) {
  const nowHour = epochHour(now);
  const surfaceRows = rows.filter((row) => row.event === 'surface');
  const markdownRows = rows.filter((row) => row.event === 'markdown');
  const pageRows = rows.filter((row) => row.event === 'page');
  const hours = rows.map((row) => row.hour).filter((hour) => hour !== null);

  return {
    counted: rows.length > 0,
    totals: windowTotals(rows, nowHour),
    surfaceTotals: windowTotals(surfaceRows, nowHour),
    markdownTotals: windowTotals(markdownRows, nowHour),
    botPageTotals: windowTotals(pageRows, nowHour),
    surfaces: tally(surfaceRows, ({ path }) => ({ path }), nowHour),
    clients: summarizeClients(rows, nowHour),
    verification: verificationTotals(rows, nowHour),
    pages: tally(markdownRows, ({ path }) => ({ path }), nowHour),
    botPages: tally(pageRows, ({ path }) => ({ path }), nowHour),
    lastHour: hours.length === 0 ? null : Math.max(...hours),
  };
}

/**
 * @param {Array<{ hour: number | null, host: string, count: number }>} rows
 * @param {Date} now
 * @returns {{ rows: Array<{ host: string, total: number, day: number, week: number, month: number, lastHour: number | null }>, omitted: number }}
 */
export function summarizeSigners(rows, now = new Date()) {
  const nowHour = epochHour(now);
  return tally(
    rows,
    ({ host }) => ({ host }),
    nowHour,
    (a, b) => b.week - a.week || b.month - a.month
  );
}

/**
 * @param {Array<{ hour: number | null, host: string, form: string, count: number }>} rows
 * @param {Date} now
 * @returns {{ rows: Array<{ host: string, form: string, day: number, week: number, lastHour: number | null }>, omitted: number, totals: { day: number, week: number } }}
 */
export function summarizeUnverified(rows, now = new Date()) {
  const nowHour = epochHour(now);
  const recent = rows.filter((row) => inWindow(row, nowHour, WINDOW_HOURS.week));
  const totals = windowTotals(recent, nowHour);
  const { rows: tallied, omitted } = tally(
    recent,
    ({ host, form }) => ({ host, form }),
    nowHour,
    (a, b) => b.week - a.week || b.day - a.day
  );
  return {
    rows: tallied.map(({ host, form, day, week, lastHour }) => ({ host, form, day, week, lastHour })),
    omitted,
    totals: { day: totals.day, week: totals.week },
  };
}

/**
 * @param {ReturnType<typeof flattenMcpHashes>} rows
 * @param {Date} now
 */
export function summarizeMcp(rows, now = new Date()) {
  const nowHour = epochHour(now);
  const methodRows = rows.filter((row) => row.kind === 'method');
  const clientRows = rows.filter((row) => row.kind === 'client');
  const counted = new Map(tally(methodRows, ({ method }) => ({ method }), nowHour).rows.map((row) => [row.method, row]));

  return {
    methods: {
      rows: [...MCP_METHODS, OTHER_MCP_METHOD].map((method) => {
        const found = counted.get(method);
        return { method, day: found?.day ?? 0, week: found?.week ?? 0, month: found?.month ?? 0, total: found?.total ?? 0 };
      }),
    },
    clients: tally(
      clientRows,
      ({ name, protocolVersion }) => ({ name, protocolVersion }),
      nowHour,
      (a, b) => b.week - a.week || b.month - a.month
    ),
  };
}

/**
 * @param {ReturnType<typeof flattenA2aHashes>} rows
 * @param {Date} now
 */
export function summarizeA2a(rows, now = new Date()) {
  const nowHour = epochHour(now);
  /**
   * @param {'method' | 'skill' | 'tier'} kind
   * @param {readonly string[]} values
   * @returns {Array<{ kind: 'method' | 'skill' | 'tier', value: string, day: number, week: number, month: number, total: number }>}
   */
  const rowsFor = (kind, values) => {
    const counted = new Map(
      tally(rows.filter((row) => row.kind === kind), ({ value }) => ({ value }), nowHour).rows.map((row) => [row.value, row])
    );
    return values.map((value) => {
      const found = counted.get(value);
      return { kind, value, day: found?.day ?? 0, week: found?.week ?? 0, month: found?.month ?? 0, total: found?.total ?? 0 };
    });
  };
  return {
    methods: { rows: rowsFor('method', A2A_METHOD_VALUES) },
    skills: { rows: rowsFor('skill', A2A_SKILL_VALUES) },
    tiers: { rows: rowsFor('tier', A2A_TIER_VALUES) },
  };
}


export const HOURLY_RETENTION_HOURS = WINDOW_HOURS.month * 2;

export const ROLLUP_MARGIN_HOURS = 48;

export const HOURLY_LOOKBACK_DAYS = (HOURLY_RETENTION_HOURS + ROLLUP_MARGIN_HOURS) / 24;

export const SUB_HASH_LOOKBACK_DAYS = (WINDOW_HOURS.month + ROLLUP_MARGIN_HOURS) / 24;

/** @param {Date} now */
export function rollupCutoffHour(now) {
  return windowStart(epochHour(now), HOURLY_RETENTION_HOURS) - ROLLUP_MARGIN_HOURS;
}

/**
 * @param {string[]} days
 * @param {Date} now
 * @returns {string[]}
 */
export function rollupEligibleDays(days, now) {
  const cutoff = rollupCutoffHour(now);
  return days.filter((day) => {
    const lastHour = bucketHour(day, '23');
    return lastHour !== null && lastHour < cutoff;
  });
}

export const DAY_CLOSE_MARGIN_HOURS = 1;

/**
 * @param {string} day
 * @param {Date} now
 */
export function isClosedDay(day, now) {
  const lastHour = bucketHour(day, '23');
  return lastHour !== null && lastHour + DAY_CLOSE_MARGIN_HOURS < epochHour(now);
}

const DAY_PARTS = Object.freeze(/** @type {const} */ (['hits', 'signers', 'mcp', 'a2a', 'unverified']));

/** @typedef {Record<(typeof DAY_PARTS)[number], Record<string, string>>} DayRecord */

/**
 * @param {string | undefined} stored
 * @returns {DayRecord | null}
 */
export function parseClosedDay(stored) {
  try {
    const parsed = JSON.parse(stored ?? 'null');
    const isFieldMap = (/** @type {unknown} */ part) => part !== null && typeof part === 'object' && !Array.isArray(part);
    if (!isFieldMap(parsed) || !DAY_PARTS.every((part) => isFieldMap(parsed[part]))) return null;
    return /** @type {DayRecord} */ (Object.fromEntries(DAY_PARTS.map((part) => [part, toFieldMap(parsed[part])])));
  } catch {
    return null;
  }
}

/**
 * @param {Record<string, string | number>} fields
 * @param {string} [version]
 * @returns {Record<string, number>}
 */
export function foldDayFields(fields, version = KEY_VERSION) {
  /** @type {Record<string, number>} */
  const folded = {};
  for (const [field, rawCount] of Object.entries(fields ?? {})) {
    const parsed = parseHitField(field, version);
    if (!parsed) continue;
    const count = Number(rawCount);
    if (!Number.isFinite(count) || count <= 0) continue;
    const monthField = monthFieldFor(parsed, version);
    folded[monthField] = (folded[monthField] ?? 0) + count;
  }
  return folded;
}

/**
 * @param {Array<{ day: string, fields: Record<string, string>, version?: string }>} dayHashes
 * @returns {string[][]}
 */
export function rollupCommands(dayHashes) {
  const commands = [];
  for (const { day, fields, version = KEY_VERSION } of dayHashes) {
    const month = monthOf(day);
    const folded = foldDayFields(fields, version);
    commands.push(['SREM', daysKeyFor(version), day]);
    if (Object.keys(folded).length > 0) {
      commands.push(['SADD', monthsKeyFor(version), month]);
      for (const [field, count] of Object.entries(folded)) {
        commands.push(['HINCRBY', monthKeyFor(month, version), field, String(count)]);
      }
    }
    commands.push(['DEL', dayKeyFor(day, version)]);
    if (version === KEY_VERSION) {
      commands.push(['DEL', signersKeyFor(day, version)]);
      commands.push(['DEL', mcpKeyFor(day, version)]);
      commands.push(['DEL', a2aKeyFor(day, version)]);
      commands.push(['DEL', unverifiedKeyFor(day, version)]);
      commands.push(['DEL', clientNamesKeyFor(day, version)]);
    }
  }
  return commands;
}

export const ROLLUP_LOCK_TTL_SECONDS = 60;

/**
 * @param {string} token
 */
export function rollupLockCommand(token) {
  return ['SET', ROLLUP_LOCK_KEY, token, 'NX', 'EX', String(ROLLUP_LOCK_TTL_SECONDS)];
}

const READ_TIMEOUT_MS = 2500;

/**
 * @param {unknown} result
 * @returns {Record<string, string>}
 */
export function toFieldMap(result) {
  if (Array.isArray(result)) {
    /** @type {Record<string, string>} */
    const fields = {};
    for (let i = 0; i + 1 < result.length; i += 2) fields[String(result[i])] = String(result[i + 1]);
    return fields;
  }
  if (result && typeof result === 'object') {
    return Object.fromEntries(Object.entries(result).map(([key, value]) => [key, String(value)]));
  }
  return {};
}

/**
 * @param {{ url: string, token: string }} store
 * @param {string[][]} commands
 * @param {typeof fetch} fetchImpl
 */
function pipeline(store, commands, fetchImpl) {
  visitsBudgetFor(fetchImpl).owe(commands.length);
  return post(store, commands, fetchImpl);
}

/**
 * @param {{ url: string, token: string }} store
 * @param {string[][]} commands
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<unknown[]>}
 */
async function post(store, commands, fetchImpl) {
  const response = await fetchImpl(`${store.url}/pipeline`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${store.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands),
    signal: AbortSignal.timeout(READ_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`status-${response.status}`);
  const payload = await response.json();
  if (!Array.isArray(payload)) throw new Error('malformed-pipeline-response');
  return payload.map((entry) => {
    if (entry && typeof entry === 'object' && 'error' in entry && entry.error) {
      throw new Error(String(entry.error));
    }
    return entry?.result ?? null;
  });
}

const afterCapReadFor = onePerFetch(() => /** @type {{ day?: string, traffic?: Extract<Awaited<ReturnType<typeof readAgentTraffic>>, { ok: true }> }} */ ({}));

/**
 * @param {{ env?: Record<string, string | undefined>, fetchImpl?: typeof fetch, now: Date, fixture?: string | null }} options
 * @returns {Promise<{ ok: true, dayHashes: Array<{ day: string, version: string, fields: Record<string, string> }>, monthHashes: Array<{ month: string, version: string, fields: Record<string, string> }>, signerHashes: Array<{ day: string, fields: Record<string, string> }>, mcpHashes: Array<{ day: string, fields: Record<string, string> }>, a2aHashes: Array<{ day: string, fields: Record<string, string> }>, unverifiedHashes: Array<{ day: string, fields: Record<string, string> }> } | { ok: false, reason: string }>}
 */
export async function readAgentTraffic({ env = process.env, fetchImpl = fetch, now, fixture = null }) {
  try {
    if (env.AGENT_TRAFFIC_FIXTURE === '1' && !env.VERCEL) {
      if (fixture === 'empty') {
        return { ok: true, dayHashes: [], monthHashes: [], signerHashes: [], mcpHashes: [], a2aHashes: [], unverifiedHashes: [] };
      }
      return {
        ok: true,
        dayHashes: fixtureDayHashes(now),
        monthHashes: fixtureMonthHashes(now),
        signerHashes: fixtureSignerHashes(now),
        mcpHashes: fixtureMcpHashes(now),
        a2aHashes: fixtureA2aHashes(now),
        unverifiedHashes: fixtureUnverifiedHashes(now),
      };
    }

    const store = readStoreConfig(env);
    if (!store) return { ok: false, reason: 'no-store' };

    const budget = visitsBudgetFor(fetchImpl);
    const today = counterDay(now);
    const afterCap = afterCapReadFor(fetchImpl);
    if (afterCap.day === today && afterCap.traffic) return afterCap.traffic;

    const sets = await pipeline(
      store,
      [
        ...KEY_VERSIONS.flatMap((version) => [
          ['SMEMBERS', daysKeyFor(version)],
          ['SMEMBERS', monthsKeyFor(version)],
        ]),
        ['HGETALL', CLOSED_DAYS_KEY],
      ],
      fetchImpl
    );
    const storedClosedDays = toFieldMap(sets[KEY_VERSIONS.length * 2]);

    /** @type {Array<{ day: string, version: string }>} */
    const orderedDays = [];
    /** @type {Array<{ month: string, version: string }>} */
    const orderedMonths = [];
    KEY_VERSIONS.forEach((version, index) => {
      const days = sets[index * 2];
      const months = sets[index * 2 + 1];
      if (Array.isArray(days)) {
        for (const day of [...days].map(String).sort()) orderedDays.push({ day, version });
      }
      if (Array.isArray(months)) {
        for (const month of [...months].map(String).filter(isCounterMonth).sort()) orderedMonths.push({ month, version });
      }
    });
    if (orderedDays.length === 0 && orderedMonths.length === 0) {
      return { ok: true, dayHashes: [], monthHashes: [], signerHashes: [], mcpHashes: [], a2aHashes: [], unverifiedHashes: [] };
    }

    const eligible = new Set(
      rollupEligibleDays(
        orderedDays.map(({ day }) => day),
        now
      )
    );
    const anyEligible = orderedDays.some(({ day }) => eligible.has(day));
    const subCutoff = windowStart(epochHour(now), WINDOW_HOURS.month) - ROLLUP_MARGIN_HOURS;
    const currentDays = orderedDays.filter(({ version }) => version === KEY_VERSION).map(({ day }) => day);
    const recentDays = currentDays.filter((day) => {
      const lastHour = bucketHour(day, '23');
      return lastHour !== null && lastHour >= subCutoff;
    });

    /** @type {Map<string, DayRecord>} */
    const closedDays = new Map();
    for (const day of currentDays) {
      const record = isClosedDay(day, now) && !eligible.has(day) ? parseClosedDay(storedClosedDays[day]) : null;
      if (record) closedDays.set(day, record);
    }
    const isSaved = (/** @type {string} */ day, version = KEY_VERSION) => version === KEY_VERSION && closedDays.has(day);
    const recentUnsaved = recentDays.filter((day) => !isSaved(day));

    const keys = [
      ...orderedDays.filter(({ day, version }) => !isSaved(day, version)).map(({ day, version }) => dayKeyFor(day, version)),
      ...orderedMonths.map(({ month, version }) => monthKeyFor(month, version)),
      ...[signersKeyFor, mcpKeyFor, a2aKeyFor, unverifiedKeyFor].flatMap((keyFor) => recentUnsaved.map((day) => keyFor(day))),
    ];
    const commands = keys.map((key) => ['HGETALL', key]);
    if (anyEligible) commands.push(rollupLockCommand(now.toISOString()));

    budget.owe(commands.length);
    const bill = budget.bill(today);
    /** @type {unknown[]} */
    let results = [];
    try {
      results = await post(store, [...commands, ...bill.commands], fetchImpl);
    } finally {
      bill.settle(results[commands.length]);
    }
    const fieldsByKey = new Map(keys.map((key, index) => [key, toFieldMap(results[index])]));
    const fieldsOf = (/** @type {string} */ key) => fieldsByKey.get(key) ?? {};
    const recordOf = (/** @type {string} */ day) =>
      closedDays.get(day) ?? {
        hits: fieldsOf(dayKeyFor(day)),
        signers: fieldsOf(signersKeyFor(day)),
        mcp: fieldsOf(mcpKeyFor(day)),
        a2a: fieldsOf(a2aKeyFor(day)),
        unverified: fieldsOf(unverifiedKeyFor(day)),
      };

    const dayHashes = orderedDays.map(({ day, version }) => ({
      day,
      version,
      fields: version === KEY_VERSION ? recordOf(day).hits : fieldsOf(dayKeyFor(day, version)),
    }));
    const monthHashes = orderedMonths.map(({ month, version }) => ({ month, version, fields: fieldsOf(monthKeyFor(month, version)) }));
    const recentHashes = (/** @type {(typeof DAY_PARTS)[number]} */ part) =>
      recentDays.map((day) => ({ day, fields: recordOf(day)[part] }));

    if (anyEligible && results[commands.length - 1] !== null) {
      await rollUp(store, dayHashes.filter(({ day }) => eligible.has(day)), fetchImpl);
    }

    const toSave = currentDays.filter((day) => isClosedDay(day, now) && !eligible.has(day) && !closedDays.has(day));
    const kept = new Set(currentDays.filter((day) => !eligible.has(day)));
    const toDrop = Object.keys(storedClosedDays).filter((day) => !kept.has(day));
    await saveClosedDays(store, toSave.map((day) => [day, recordOf(day)]), toDrop, fetchImpl);

    /** @type {Extract<Awaited<ReturnType<typeof readAgentTraffic>>, { ok: true }>} */
    const traffic = {
      ok: true,
      dayHashes,
      monthHashes,
      signerHashes: recentHashes('signers'),
      mcpHashes: recentHashes('mcp'),
      a2aHashes: recentHashes('a2a'),
      unverifiedHashes: recentHashes('unverified'),
    };
    if (budget.isSpent(today)) Object.assign(afterCap, { day: today, traffic });
    return traffic;
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.name || error.message : 'error' };
  }
}

/**
 * @param {{ url: string, token: string }} store
 * @param {Array<{ day: string, fields: Record<string, string> }>} dayHashes
 * @param {typeof fetch} fetchImpl
 */
async function rollUp(store, dayHashes, fetchImpl) {
  try {
    const commands = rollupCommands(dayHashes);
    if (commands.length > 0) await pipeline(store, commands, fetchImpl);
  } catch {
    return;
  }
}

/**
 * @param {{ url: string, token: string }} store
 * @param {Array<[string, DayRecord]>} toSave
 * @param {string[]} toDrop
 * @param {typeof fetch} fetchImpl
 */
async function saveClosedDays(store, toSave, toDrop, fetchImpl) {
  const commands = [];
  if (toSave.length > 0) commands.push(['HSET', CLOSED_DAYS_KEY, ...toSave.flatMap(([day, record]) => [day, JSON.stringify(record)])]);
  if (toDrop.length > 0) commands.push(['HDEL', CLOSED_DAYS_KEY, ...toDrop]);
  try {
    if (commands.length > 0) await pipeline(store, commands, fetchImpl);
  } catch {
    return;
  }
}

/**
 * @param {Date} now
 */
function fixtureDayHashes(now) {
  const nowHour = epochHour(now);
  /** @type {Array<[number, string, number]>} */
  const seed = [
    [0, 'surface|curl|/llms.txt|self-reported', 4],
    [1, 'surface|claudebot|/agents.md|self-reported', 3],
    [2, 'surface|gptbot|/llms.txt|self-reported', 2],
    [5, 'surface|none|/.well-known/agent-card.json|', 2],
    [9, 'markdown|curl|/about|signed', 1],
    [30, 'surface|perplexitybot|/robots.txt|self-reported', 6],
    [40, 'surface|other|/.well-known/*|', 3],
    [70, 'markdown|claude-user|/writing/accessibility-and-ai|self-reported', 2],
    [150, 'surface|curl|/.well-known/agent-skills/index.json|self-reported', 5],
    [400, 'surface|googlebot|/sitemap-index.xml|self-reported', 8],
    [700, 'surface|browser|/llms-full.txt|', 1],
    [3, 'page|gptbot|/writing/accessibility-and-ai|self-reported', 5],
    [6, 'page|google-agent|/writing/accessibility-and-ai|signed', 1],
    [12, 'page|perplexitybot|/about|self-reported', 2],
    [80, 'page|claudebot|/writing/accessibility-and-ai|self-reported', 4],
    [4, 'surface|steward-audit|/llms.txt|signed', 6],
    [4, 'surface|steward-audit|/mcp|signed', 2],
    [4, 'surface|steward-audit|/a2a|signed', 2],
    [40, 'surface|steward-audit|/robots.txt|signed', 4],
    [0, 'surface|argus|/llms.txt|signed', 3],
    [12, 'page|argus|/about|self-reported', 2],
    [3, 'surface|audit-consultant|/mcp|self-reported', 2],
    [2, 'surface|other-bot|/robots.txt|signed', 3],
    [2, 'surface|examplebot|/robots.txt|self-reported', 4],
    [2, 'surface|other-bot|/robots.txt|self-reported', 1],
    [30, 'page|other-bot|/about|signed', 2],
    [31, 'surface|other-bot|/llms.txt|self-reported', 2],
  ];

  /** @type {Map<string, Record<string, string>>} */
  const byDay = new Map();
  for (const [hoursAgo, suffix, count] of seed) {
    const at = hourStart(nowHour - hoursAgo);
    const day = at.toISOString().slice(0, 10);
    const hour = at.toISOString().slice(11, 13);
    const fields = byDay.get(day) ?? {};
    fields[`${hour}|${suffix}`] = String(count);
    byDay.set(day, fields);
  }
  return [...byDay.entries()].sort().map(([day, fields]) => ({ day, version: KEY_VERSION, fields }));
}

/**
 * @param {Date} now
 */
function fixtureSignerHashes(now) {
  const nowHour = epochHour(now);
  /** @type {Array<[number, string, number]>} */
  const seed = [
    [2, 'signer.example', 3],
    [9, 'signer.example', 1],
    [30, 'agent.example.net', 2],
    [400, 'signer.example', 5],
    [500, 'other-host', 1],
  ];

  /** @type {Map<string, Record<string, string>>} */
  const byDay = new Map();
  for (const [hoursAgo, host, count] of seed) {
    const at = hourStart(nowHour - hoursAgo);
    const day = at.toISOString().slice(0, 10);
    const hour = at.toISOString().slice(11, 13);
    const fields = byDay.get(day) ?? {};
    fields[`${hour}|${host}`] = String(count);
    byDay.set(day, fields);
  }
  return [...byDay.entries()].sort().map(([day, fields]) => ({ day, fields }));
}

/**
 * @param {Date} now
 */
function fixtureUnverifiedHashes(now) {
  const nowHour = epochHour(now);
  /** @type {Array<[number, string, number]>} */
  const seed = [
    [1, 'signer.example|member-directory', 2],
    [4, 'other-host|string', 1],
    [30, 'no-host|unparsed', 3],
    [60, 'other-host|member-jwks-uri', 1],
  ];

  /** @type {Map<string, Record<string, string>>} */
  const byDay = new Map();
  for (const [hoursAgo, field, count] of seed) {
    const at = hourStart(nowHour - hoursAgo);
    const day = at.toISOString().slice(0, 10);
    const hour = at.toISOString().slice(11, 13);
    const fields = byDay.get(day) ?? {};
    fields[`${hour}|${field}`] = String(count);
    byDay.set(day, fields);
  }
  return [...byDay.entries()].sort().map(([day, fields]) => ({ day, fields }));
}

/**
 * @param {Date} now
 */
function fixtureMcpHashes(now) {
  const nowHour = epochHour(now);
  /** @type {Array<[number, string, number]>} */
  const seed = [
    [1, 'method|initialize', 3],
    [1, 'method|tools/list', 3],
    [2, 'method|tools/call', 2],
    [9, 'method|other-method', 4],
    [30, 'method|server/discover', 2],
    [400, 'method|initialize', 5],
    [1, 'client|example-client|2025-06-18', 3],
    [30, 'client|probe.example|2025-03-26', 2],
    [400, 'client|example-client|2025-06-18', 5],
    [500, 'client|unnamed|unstated', 1],
    [4, 'method|tools/call|self', 2],
  ];

  /** @type {Map<string, Record<string, string>>} */
  const byDay = new Map();
  for (const [hoursAgo, suffix, count] of seed) {
    const at = hourStart(nowHour - hoursAgo);
    const day = at.toISOString().slice(0, 10);
    const hour = at.toISOString().slice(11, 13);
    const fields = byDay.get(day) ?? {};
    fields[`${hour}|${suffix}`] = String(count);
    byDay.set(day, fields);
  }
  return [...byDay.entries()].sort().map(([day, fields]) => ({ day, fields }));
}

/**
 * @param {Date} now
 */
function fixtureA2aHashes(now) {
  const nowHour = epochHour(now);
  /** @type {Array<[number, string, number]>} */
  const seed = [
    [1, 'method|SendMessage', 4],
    [2, 'method|GetTask', 2],
    [9, 'method|other-method', 1],
    [30, 'method|unparsed', 2],
    [400, 'method|SendMessage', 6],
    [1, 'skill|ask-about-site', 3],
    [2, 'skill|audit-a-site', 1],
    [1, 'skill|none', 1],
    [400, 'skill|ask-about-site', 6],
    [2, 'tier|fast', 1],
    [30, 'tier|deep', 1],
    [1, 'tier|none', 3],
    [4, 'method|SendMessage|self', 2],
    [4, 'skill|audit-a-site|self', 1],
    [4, 'tier|fast|self', 1],
  ];

  /** @type {Map<string, Record<string, string>>} */
  const byDay = new Map();
  for (const [hoursAgo, suffix, count] of seed) {
    const at = hourStart(nowHour - hoursAgo);
    const day = at.toISOString().slice(0, 10);
    const hour = at.toISOString().slice(11, 13);
    const fields = byDay.get(day) ?? {};
    fields[`${hour}|${suffix}`] = String(count);
    byDay.set(day, fields);
  }
  return [...byDay.entries()].sort().map(([day, fields]) => ({ day, fields }));
}

/**
 * @param {Date} now
 */
function fixtureMonthHashes(now) {
  const month = hourStart(epochHour(now) - 24 * 200)
    .toISOString()
    .slice(0, 7);
  return [
    {
      month,
      version: LEGACY_KEY_VERSION,
      fields: {
        'surface|curl|/llms.txt': '12',
        'surface|googlebot|/sitemap-index.xml': '9',
        'markdown|claude-user|/writing/accessibility-and-ai': '4',
      },
    },
  ];
}
