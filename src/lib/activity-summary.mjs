import { A2A_METHODS, countWord, methodsPlain } from './a2a-methods.mjs';
import {
  SUB_HASH_LOOKBACK_DAYS,
  epochHour,
  hourStart,
  summarizeA2a,
  summarizeClients,
  summarizeMcp,
  summarizeSigners,
  summarizeTraffic,
  summarizeUnverified,
  takeCount,
} from './agent-traffic.mjs';
import {
  ABSENT_FAMILY,
  BROWSER_FAMILY,
  FALLBACK_FAMILY,
  MAX_MCP_CLIENTS_PER_DAY,
  MAX_MCP_VERSIONS_PER_DAY,
  OTHER_MCP_CLIENT,
  OTHER_MCP_VERSION,
  NO_HOST,
  OTHER_SIGNER_HOST,
  SELF_AUDIT_FAMILIES,
  UNNAMED_BOT_FAMILY,
  UNNAMED_MCP_CLIENT,
  UNSTATED_MCP_VERSION,
  isSelfAuditFamily,
} from './agent-hits.mjs';

/**
 * @template {{ family: string }} T
 * @param {T[]} rows
 * @returns {T[]}
 */
export function excludeSelfAuditTraffic(rows) {
  return rows.filter((row) => !isSelfAuditFamily(row.family));
}

/**
 * @template {{ self?: boolean }} T
 * @param {T[]} rows
 * @returns {T[]}
 */
export function excludeSelfAuditCensus(rows) {
  return rows.filter((row) => !row.self);
}

/**
 * @typedef {{ hour: number | null, family: string, verification?: string, count: number, unnamedFamily?: string }} ClientRow
 */

/**
 * @template {ClientRow} T
 * @param {T[]} rows
 * @param {Array<{ hour: number | null, host: string, count: number }>} signers
 * @returns {T[]}
 */
export function nameSigners(rows, signers) {
  /** @type {Map<number | null, Array<{ host: string, count: number }>>} */
  const hostsByHour = new Map();
  /** @type {Map<string, number>} */
  const storedByName = new Map();
  for (const { hour, family, verification, count } of rows) {
    if (verification === 'signed') storedByName.set(`${hour}|${family}`, (storedByName.get(`${hour}|${family}`) ?? 0) + count);
  }
  for (const { hour, host, count } of signers) {
    const unmatched = count - (storedByName.get(`${hour}|${host}`) ?? 0);
    if (unmatched > 0) hostsByHour.set(hour, [...(hostsByHour.get(hour) ?? []), { host, count: unmatched }]);
  }

  const result = [];
  /** @type {Map<number | null, T[]>} */
  const unnamed = new Map();
  for (const row of rows) {
    const signedWithoutHost = row.verification === 'signed' && !row.family.includes('.') && !isSelfAuditFamily(row.family);
    if (signedWithoutHost && hostsByHour.has(row.hour)) unnamed.set(row.hour, [...(unnamed.get(row.hour) ?? []), row]);
    else result.push(row);
  }
  for (const [hour, pool] of unnamed) {
    const hosts = hostsByHour.get(hour) ?? [];
    const signed = pool.reduce((sum, row) => sum + row.count, 0);
    const verified = hosts.reduce((sum, { count }) => sum + count, 0);
    let left = pool;
    if (verified <= signed) {
      for (const { host, count } of hosts) {
        if (host === OTHER_SIGNER_HOST) continue;
        const split = takeCount(left, count);
        left = split.left;
        result.push(...split.taken.map((row) => ({ ...row, family: host, unnamedFamily: row.family })));
      }
    }
    result.push(...left);
  }
  return result;
}

export const CHART_HOURS = 24;

export const BAR_CEILING_PERCENT = 82;

const BAR_FLOOR_PERCENT = 4;

const UNKNOWN_FAMILIES = new Set([FALLBACK_FAMILY, ABSENT_FAMILY, UNNAMED_BOT_FAMILY]);

/**
 * @param {string} family
 * @returns {'named' | 'browser' | 'unknown'}
 */
export function clientKind(family) {
  if (family === BROWSER_FAMILY) return 'browser';
  return UNKNOWN_FAMILIES.has(family) ? 'unknown' : 'named';
}

export const FAMILY_NOTES = Object.freeze({
  none: 'sent no user agent',
  other: 'unrecognised',
  'other-bot': 'says it is a bot, unnamed here',
  'steward-audit': 'this site\'s own nightly auditor',
  argus: 'this site\'s own inspector',
  'audit-consultant': 'this site\'s own audit consultant',
});

/** @param {string} [quote] */
export function selfAuditAgents(quote = '') {
  const named = SELF_AUDIT_FAMILIES.map((family) => `${FAMILY_NOTES[family]} (${quote}${family}${quote})`);
  return new Intl.ListFormat('en-GB').format(named);
}

const SELF_AUDITS_SENTENCE = `External counts exclude ${selfAuditAgents()}; all of them are included when self-audits are shown.`;

export const VERIFICATION_LABELS = Object.freeze({
  signed: 'signed',
  'self-reported': 'self-reported',
  '': '',
});

/** @param {string | undefined} state */
export function verificationLabel(state) {
  return VERIFICATION_LABELS[/** @type {keyof typeof VERIFICATION_LABELS} */ (state ?? '')] ?? '';
}

export const VERCEL_CHECK_LEGEND =
  'The share of requests under each name that Vercel, which hosts this site, verified as coming from the bot it names. Vercel counts every file it serves, so the share is of its own count.';

export const SIGNER_HOST_NOTES = Object.freeze({
  [OTHER_SIGNER_HOST]: 'past the day\'s cap of named hosts',
});

export const SIGNERS_LEGEND =
  'Each row is a Web Bot Auth signature that verified against the key directory at this host, leaving out this site\'s own agents. The host is the operator\'s domain, recorded alone, and it is also the client\'s name in By client. ' +
  `Last verified is the UTC hour of the newest signature from this host that verified, looking back at least ${SUB_HASH_LOOKBACK_DAYS} days.`;

export const UNVERIFIED_FORMS = Object.freeze({
  string: 'a bare String',
  member: 'a dictionary member with no parameter',
  'member-directory': 'a member with type=directory',
  'member-jwks-uri': 'a member with type=jwks_uri',
  'member-cimd': 'a member with type=cimd',
  'member-other': 'a member with any other parameter',
  unparsed: 'neither a String nor a member',
});

export const UNVERIFIED_HOST_NOTES = Object.freeze({
  [OTHER_SIGNER_HOST]: 'any host that has not verified here in the last 7 days',
  [NO_HOST]: 'the header named no usable https host',
});

export const UNVERIFIED_LEGEND =
  'Each row counts requests that offered a Web Bot Auth Signature-Agent header that did not verify, by the host the header named and the form of the header\'s first member. The host is what the sender wrote, and a row does not show that this host sent the request. A host is named only if a signature from it verified here in the last 7 days, or it is a signer this site names; every other failed signature is counted under other host.';

export const MCP_CLIENT_NOTES = Object.freeze({
  [UNNAMED_MCP_CLIENT]: 'the request gave no name',
  [OTHER_MCP_CLIENT]: `past the day's cap of ${MAX_MCP_CLIENTS_PER_DAY} names`,
});

export const MCP_VERSION_NOTES = Object.freeze({
  [UNSTATED_MCP_VERSION]: 'the request gave no revision',
  [OTHER_MCP_VERSION]: `past the day's cap of ${MAX_MCP_VERSIONS_PER_DAY} revisions`,
});

export const MCP_CLIENTS_LEGEND =
  'Each row is a client that identified itself to /mcp: the name it gave itself and the protocol revision it asked for. A 2025-era client gives both in its initialize request, once per session; a 2026-07-28 client gives them in the _meta envelope of every request, so its row counts requests. The client chooses both, so a row shows what a piece of software says it is, not who runs it.';

export const MCP_METHODS_LEGEND =
  'Every POST to /mcp counts once under its JSON-RPC method, whether the server answered it or refused it. other-method covers any method not listed, a notification, and a body that is not a JSON-RPC request. server/discover is the discovery request of the 2026-07-28 protocol revision. ' +
  SELF_AUDITS_SENTENCE;

export const MCP_COUNTS_NOTE =
  'A POST to the MCP endpoint is also counted by its JSON-RPC method, and a request that identifies its client, an initialize or any request carrying the 2026-07-28 _meta envelope, by the client name and protocol revision it gives. A client name is the name of a piece of software, such as an editor or an inspector tool, and not of a person; it is stored alone, lowercased and cut to 64 characters, and nothing else in the request body is read.';

export const A2A_METHODS_LEGEND =
  `Every POST to /a2a counts once under its JSON-RPC method, whether the endpoint answered it or refused it. ${methodsPlain()} are the ${countWord(A2A_METHODS.length)} methods it implements, and their pre-1.0 spellings count under them. other-method is any method not listed, and a body that is not a JSON-RPC request. unparsed is a body that was not JSON at all. ${SELF_AUDITS_SENTENCE}`;

export const A2A_SKILLS_LEGEND =
  'Each SendMessage that carries text counts once under the skill it routed to, and an audit request counts once under the tier it asked for: fast answers in the call, deep starts a durable workflow and is the costly path. none is a request that routed to no skill, such as a GetTask or a malformed message. ' +
  SELF_AUDITS_SENTENCE;

export const A2A_COUNTS_NOTE =
  'A POST to the A2A endpoint is also counted by its JSON-RPC method, the skill it routed to and the audit tier it asked for, each from a fixed list. The message text, the audited site and the task id are not read into the store.';

/** @param {number} hour */
function hourLabel(hour) {
  return String(hour).padStart(2, '0');
}

/**
 * @param {Array<{ hour: number | null, count: number }>} rows
 * @param {Date} now
 */
export function hourlySeries(rows, now) {
  const nowHour = epochHour(now);
  const oldest = nowHour - (CHART_HOURS - 1);

  /** @type {Map<number, number>} */
  const counts = new Map();
  for (const row of rows) {
    if (row.hour === null || row.hour < oldest || row.hour > nowHour) continue;
    counts.set(row.hour, (counts.get(row.hour) ?? 0) + row.count);
  }

  const peak = Math.max(0, ...counts.values());

  const series = [];
  for (let hour = oldest; hour <= nowHour; hour += 1) {
    const count = counts.get(hour) ?? 0;
    const utcHour = hourStart(hour).getUTCHours();
    series.push({
      bucket: hour,
      utcHour,
      count,
      percent:
        count === 0 || peak === 0
          ? 0
          : Math.max(BAR_FLOOR_PERCENT, Math.round((count / peak) * BAR_CEILING_PERCENT)),
      tick: utcHour % 6 === 0 ? hourLabel(utcHour) : '',
    });
  }
  return series;
}

/**
 * @param {Array<{ hour: number | null, event: string, family: string, path: string, count: number }>} rows
 * @param {Date} now
 */
export function lastHourRows(rows, now) {
  const nowHour = epochHour(now);

  /** @type {Map<string, { family: string, path: string, kind: string, count: number }>} */
  const pairs = new Map();
  let total = 0;
  for (const row of rows) {
    if (row.hour !== nowHour) continue;
    total += row.count;
    const key = `${row.family}\u0000${row.path}`;
    const found = pairs.get(key);
    if (found) found.count += row.count;
    else pairs.set(key, { family: row.family, path: row.path, kind: clientKind(row.family), count: row.count });
  }

  const sorted = [...pairs.values()].sort(
    (a, b) =>
      b.count - a.count || a.family.localeCompare(b.family) || a.path.localeCompare(b.path)
  );
  return { rows: sorted, total };
}

/** @param {Date} at */
export function utcStamp(at) {
  return `${at.toISOString().replace('T', ' ').slice(0, 16)} UTC`;
}

/**
 * @param {Array<{ hour: number | null, event: string, family: string, path: string, count: number }>} rows
 * @param {Date} now
 * @param {{ signers?: Array<{ hour: number | null, host: string, count: number }>, unverified?: Array<{ hour: number | null, host: string, form: string, count: number }>, mcp?: ReturnType<typeof import('./agent-traffic.mjs').flattenMcpHashes>, a2a?: ReturnType<typeof import('./agent-traffic.mjs').flattenA2aHashes> }} [extra]
 */
export function buildActivity(rows, now, { signers = [], unverified = [], mcp = [], a2a = [] } = {}) {
  const summary = summarizeTraffic(rows, now);
  const clients = summarizeClients(nameSigners(rows, signers), epochHour(now));
  const hours = hourlySeries(rows, now);
  const lastHour = lastHourRows(rows, now);

  return {
    renderedAt: now,
    counted: summary.counted,
    totals: summary.totals,
    hours,
    lastHour,
    surfaces: summary.surfaces,
    clients: {
      rows: clients.rows.map((row) => ({ ...row, kind: clientKind(row.family ?? '') })),
      omitted: clients.omitted,
    },
    verification: summary.verification,
    signers: summarizeSigners(signers, now),
    unverified: summarizeUnverified(unverified, now),
    mcp: summarizeMcp(mcp, now),
    a2a: summarizeA2a(a2a, now),
    pages: summary.pages,
    botPages: summary.botPages,
    lastCountedHour: summary.lastHour,
  };
}
