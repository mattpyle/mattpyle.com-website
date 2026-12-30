import {
  A2A_METHOD_VALUES,
  A2A_SKILLS_COUNTED,
  MCP_ENDPOINT_PATH,
  A2A_ENDPOINT_PATH,
  MCP_METHODS,
  NO_HOST,
  OTHER_MCP_METHOD,
  OTHER_SIGNER_HOST,
  isSelfAuditFamily,
} from './agent-hits.mjs';
import { epochHour, hourStart } from './agent-traffic.mjs';
import { clientKind, utcStamp, verificationLabel } from './activity-summary.mjs';

export const ACTIVITY_WINDOWS = Object.freeze(['24h', '7d', '30d']);

export const PREVIEW_LIMIT = 5;

export const FAILED_FORM_LABELS = Object.freeze({
  unparsed: 'invalid header syntax',
  string: 'legacy URL format',
  member: 'dictionary member',
  'member-directory': 'unsupported type=directory',
  'member-jwks-uri': 'unsupported type=jwks_uri',
  'member-cimd': 'unsupported type=cimd',
  'member-other': 'unsupported parameter',
});

export const CHART_SERIES = Object.freeze([
  { key: 'disc', label: 'Discovery', token: '--ds-chart-1' },
  { key: 'md', label: 'Markdown', token: '--ds-chart-2' },
  { key: 'rpc', label: 'MCP & A2A', token: '--ds-chart-3' },
  { key: 'html', label: 'Bot HTML', token: '--ds-chart-4' },
  { key: 'fail', label: 'Failed sigs', token: '--ds-chart-fail' },
]);

const SURFACE_GROUPS = Object.freeze([
  { id: 'wellknown', name: '/.well-known/* & /robots.txt' },
  { id: 'llms', name: '/llms.txt & /agents.md' },
  { id: 'bothtml', name: 'Pages read by bots (HTML)' },
  { id: 'markdown', name: 'Markdown (.md)' },
  { id: 'mcp', name: 'MCP (/mcp)' },
  { id: 'a2a', name: 'A2A (/a2a)' },
]);

const LLMS_PATHS = new Set(['/llms.txt', '/llms-full.txt', '/agents.md']);

const CALLER_ORDER = Object.freeze(['Named bots', 'CLI tools', 'Browsers', 'Unidentified', 'Self-audits']);
const CHECK_ORDER = Object.freeze(['Signed', 'IP-verified', 'Claimed UA', 'Unverified']);
const DEST_ORDER = Object.freeze(['Discovery files', 'Bot HTML', 'Markdown (.md)', 'MCP & A2A']);

const CALLER_TONES = Object.freeze({
  'Named bots': 'c1',
  'CLI tools': 'c2',
  Browsers: 'c3',
  Unidentified: 'c4',
  'Self-audits': 'pass',
});

const CHECK_TONES = Object.freeze({
  Signed: 'pass',
  'IP-verified': 'pass',
  'Claimed UA': 'c4',
  Unverified: 'c4',
});

const DEST_TONES = Object.freeze({
  'Discovery files': 'c1',
  'Bot HTML': 'c4',
  'Markdown (.md)': 'c2',
  'MCP & A2A': 'c3',
});

/** @param {string} host */
function plainHost(host) {
  if (host === OTHER_SIGNER_HOST) return 'other host';
  if (host === NO_HOST) return 'no host';
  return host;
}

/** @param {Date} date */
function utcHourStamp(date) {
  return utcStamp(date).replace(/ UTC$/, '');
}

/** @param {{ event: string, path: string }} row */
function seriesKeyFor(row) {
  if (row.event === 'markdown') return 'md';
  if (row.event === 'page') return 'html';
  if (row.path === MCP_ENDPOINT_PATH || row.path === A2A_ENDPOINT_PATH) return 'rpc';
  return 'disc';
}

/** @param {{ event: string, path: string }} row */
function surfaceGroupFor(row) {
  if (row.event === 'page') return 'bothtml';
  if (row.event === 'markdown') return 'markdown';
  if (row.path === MCP_ENDPOINT_PATH) return 'mcp';
  if (row.path === A2A_ENDPOINT_PATH) return 'a2a';
  if (LLMS_PATHS.has(row.path)) return 'llms';
  return 'wellknown';
}

/** @param {string} family */
function callerGroupFor(family) {
  if (isSelfAuditFamily(family)) return 'Self-audits';
  const kind = clientKind(family);
  if (kind === 'tool') return 'CLI tools';
  if (kind === 'browser') return 'Browsers';
  if (kind === 'unknown') return 'Unidentified';
  return 'Named bots';
}

/** @param {string | undefined} verification */
function checkGroupFor(verification) {
  if (verification === 'signed') return 'Signed';
  if (verification === 'ip-verified') return 'IP-verified';
  if (verification === 'claimed') return 'Claimed UA';
  return 'Unverified';
}

/** @param {string} series */
function destGroupFor(series) {
  if (series === 'html') return 'Bot HTML';
  if (series === 'md') return 'Markdown (.md)';
  if (series === 'rpc') return 'MCP & A2A';
  return 'Discovery files';
}

/**
 * @param {'24h' | '7d' | '30d'} win
 * @param {number} nowHour
 */
function windowBounds(win, nowHour) {
  if (win === '24h') {
    const start = nowHour - 23;
    return {
      start,
      end: nowHour,
      hours: 24,
      priorStart: start - 24,
      priorEnd: start - 1,
      compareLabel: 'prior 24h',
      bucketCount: 24,
      bucketHours: 1,
      trendParts: 6,
    };
  }
  if (win === '7d') {
    const start = nowHour - 167;
    return {
      start,
      end: nowHour,
      hours: 168,
      priorStart: start - 168,
      priorEnd: start - 1,
      compareLabel: 'prior 7d',
      bucketCount: 7,
      bucketHours: 24,
      trendParts: 7,
    };
  }
  const start = nowHour - 719;
  return {
    start,
    end: nowHour,
    hours: 720,
    priorStart: start - 720,
    priorEnd: start - 1,
    compareLabel: 'prior 30d',
    bucketCount: 30,
    bucketHours: 24,
    trendParts: 6,
  };
}

/**
 * @param {number} hour
 * @param {{ start: number, end: number }} range
 */
function inRange(hour, range) {
  return hour >= range.start && hour <= range.end;
}

/**
 * @param {Array<{ hour: number | null, event: string, family: string, path: string, verification: string, count: number }>} rows
 * @param {'24h' | '7d' | '30d'} win
 * @param {number} nowHour
 * @param {boolean} includeSteward
 * @param {Array<{ hour: number, host: string, count: number }>} signers
 * @param {Array<{ hour: number, host: string, form: string, count: number }>} unverified
 * @param {Array<{ hour: number, kind: string, method?: string, name?: string, protocolVersion?: string, count: number, self?: true }>} mcp
 * @param {Array<{ hour: number, kind: string, value: string, count: number, self?: true }>} a2a
 */
function buildVariant(rows, win, nowHour, includeSteward, signers, unverified, mcp, a2a) {
  const bounds = windowBounds(win, nowHour);
  const filteredRows = rows.filter((r) => r.hour !== null && (includeSteward || !isSelfAuditFamily(r.family)));
  const winRows = filteredRows.filter((r) => inRange(/** @type {number} */ (r.hour), bounds));
  const unvWin = unverified.filter((r) => inRange(r.hour, bounds));

  const priorRows = filteredRows.filter((r) => inRange(/** @type {number} */ (r.hour), { start: bounds.priorStart, end: bounds.priorEnd }));
  const recentRows = winRows;

  let earliestHour = Infinity;
  for (const r of filteredRows) {
    if (/** @type {number} */ (r.hour) < earliestHour) earliestHour = /** @type {number} */ (r.hour);
  }
  const priorTolerance = Math.min(24, Math.floor(bounds.hours / 4));
  const hasFullPrior = earliestHour <= bounds.priorStart + priorTolerance;
  const priorTotal = priorRows.reduce((s, r) => s + r.count, 0);

  let requests = 0;
  let verifiedCount = 0;
  let markdownCount = 0;
  let botHtmlCount = 0;
  let rpcTotal = 0;

  for (const r of winRows) {
    requests += r.count;
    if (r.verification === 'signed' || r.verification === 'ip-verified') verifiedCount += r.count;
    if (r.event === 'markdown') markdownCount += r.count;
    if (r.event === 'page') botHtmlCount += r.count;
    if (r.event === 'surface' && (r.path === MCP_ENDPOINT_PATH || r.path === A2A_ENDPOINT_PATH)) rpcTotal += r.count;
  }

  const headline = {
    requests,
    compareLabel: bounds.compareLabel,
    prevRequestsPct: hasFullPrior && priorTotal > 0 ? Math.round(((requests - priorTotal) / priorTotal) * 100) : null,
    verifiedCount,
    verifiedPct: requests > 0 ? Math.round((verifiedCount / requests) * 100) : 0,
    markdownCount,
    botHtmlCount,
    markdownSharePct: markdownCount + botHtmlCount > 0 ? Math.round((markdownCount / (markdownCount + botHtmlCount)) * 100) : 0,
    rpcTotal,
  };

  const firstDay = Math.floor(bounds.start / 24);
  const lastDay = Math.floor(bounds.end / 24);
  const buckets = [];
  if (win === '24h') {
    for (let i = 0; i < bounds.bucketCount; i += 1) {
      const bStart = bounds.start + i;
      const at = hourStart(bStart);
      const utcHour = at.getUTCHours();
      const hh = String(utcHour).padStart(2, '0');
      const iso = at.toISOString().slice(0, 10);
      const tick = utcHour % 6 === 0 ? `${hh}:00` : '';
      buckets.push({
        start: bStart,
        end: bStart,
        fullLabel: `${iso} ${hh}:00 UTC`,
        tickDesk: tick,
        tickPhone: tick,
        disc: 0,
        md: 0,
        rpc: 0,
        html: 0,
        fail: 0,
      });
    }
  } else {
    const dayCount = lastDay - firstDay + 1;
    for (let i = 0; i < dayCount; i += 1) {
      const d = firstDay + i;
      const bStart = Math.max(bounds.start, d * 24);
      const bEnd = Math.min(bounds.end, d * 24 + 23);
      const iso = hourStart(d * 24).toISOString().slice(0, 10);
      const mmdd = iso.slice(5);
      const isPartial = bStart > d * 24 || bEnd < d * 24 + 23;
      const startHh = String(hourStart(bStart).getUTCHours()).padStart(2, '0');
      const endHh = String(hourStart(bEnd).getUTCHours()).padStart(2, '0');
      const isLast = i === dayCount - 1;
      const fullLabel = isPartial ? `${iso} (${startHh}:00 to ${endHh}:00 UTC)` : iso;
      const tickDesk =
        win === '7d'
          ? mmdd
          : (i === 0 || (i % 5 === 0 && dayCount - 1 - i >= 3) || isLast ? mmdd : '');
      const tickPhone =
        win === '7d'
          ? (i === 0 || i === Math.floor((dayCount - 1) / 2) || isLast ? mmdd : '')
          : (i === 0 || i === 10 || i === 20 || isLast ? mmdd : '');
      buckets.push({
        start: bStart,
        end: bEnd,
        fullLabel,
        tickDesk,
        tickPhone,
        disc: 0,
        md: 0,
        rpc: 0,
        html: 0,
        fail: 0,
      });
    }
  }

  for (const r of winRows) {
    const h = /** @type {number} */ (r.hour);
    const idx = win === '24h' ? h - bounds.start : Math.floor(h / 24) - firstDay;
    if (idx >= 0 && idx < buckets.length) buckets[idx][seriesKeyFor(r)] += r.count;
  }
  for (const u of unvWin) {
    const idx = win === '24h' ? u.hour - bounds.start : Math.floor(u.hour / 24) - firstDay;
    if (idx >= 0 && idx < buckets.length) buckets[idx].fail += u.count;
  }

  const peak = Math.max(0, ...buckets.map((b) => Math.max(b.disc + b.md + b.rpc + b.html, b.fail)));
  const cleanBuckets = buckets.map(({ fullLabel, tickDesk, tickPhone, disc, md, rpc, html, fail }) => ({
    fullLabel,
    tickDesk,
    tickPhone,
    disc,
    md,
    rpc,
    html,
    fail,
  }));

  const recentTotal = recentRows.reduce((s, r) => s + r.count, 0);
  const partHours = bounds.hours / bounds.trendParts;

  const surfaces = SURFACE_GROUPS.map((group) => {
    const gRows = winRows.filter((r) => surfaceGroupFor(r) === group.id);
    const count = gRows.reduce((s, r) => s + r.count, 0);
    const sharePct = requests > 0 ? Math.round((count / requests) * 100) : 0;

    const recentGroupCount = recentRows.filter((r) => surfaceGroupFor(r) === group.id).reduce((s, r) => s + r.count, 0);
    const priorGroupCount = priorRows.filter((r) => surfaceGroupFor(r) === group.id).reduce((s, r) => s + r.count, 0);
    const prevCountPct =
      hasFullPrior && priorGroupCount > 0
        ? Math.round(((recentGroupCount - priorGroupCount) / priorGroupCount) * 100)
        : null;
    const prevShareDiff =
      hasFullPrior && priorTotal > 0 && recentTotal > 0
        ? Math.round(((recentGroupCount / recentTotal) - (priorGroupCount / priorTotal)) * 1000) / 10
        : null;

    const shareTrend = [];
    for (let p = 0; p < bounds.trendParts; p += 1) {
      const pStart = bounds.start + p * partHours;
      const pEnd = pStart + partHours - 1;
      let pTotal = 0;
      let pGroup = 0;
      for (const r of winRows) {
        if (!inRange(/** @type {number} */ (r.hour), { start: pStart, end: pEnd })) continue;
        pTotal += r.count;
        if (surfaceGroupFor(r) === group.id) pGroup += r.count;
      }
      shareTrend.push(pTotal > 0 ? Math.round((pGroup / pTotal) * 100) : 0);
    }

    const trust = { verified: 0, claimed: 0, unk: 0 };
    /** @type {Map<string, number>} */
    const paths = new Map();
    for (const r of gRows) {
      if (r.verification === 'signed' || r.verification === 'ip-verified') trust.verified += r.count;
      else if (r.verification === 'claimed') trust.claimed += r.count;
      else trust.unk += r.count;
      paths.set(r.path, (paths.get(r.path) ?? 0) + r.count);
    }
    const sortedPaths = [...paths.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const notablePaths = sortedPaths
      .slice(0, PREVIEW_LIMIT)
      .map(([path, count]) => ({ path, count }));
    const morePathsCount = Math.max(0, sortedPaths.length - PREVIEW_LIMIT);

    return {
      id: group.id,
      name: group.name,
      count,
      prevCountPct,
      sharePct,
      prevShareDiff,
      compareLabel: bounds.compareLabel,
      shareTrend,
      trust,
      notablePaths,
      morePathsCount,
    };
  });

  /** @type {Map<string, number>} */
  const linkTotals = new Map();
  /** @type {Map<string, number>} */
  const tripleTotals = new Map();
  for (const r of winRows) {
    const caller = callerGroupFor(r.family);
    const check = checkGroupFor(r.verification);
    const dest = destGroupFor(seriesKeyFor(r));
    const k1 = `${caller}\u0000${check}`;
    const k2 = `${check}\u0000${dest}`;
    linkTotals.set(k1, (linkTotals.get(k1) ?? 0) + r.count);
    linkTotals.set(k2, (linkTotals.get(k2) ?? 0) + r.count);
    const kt = `${caller}\u0000${check}\u0000${dest}`;
    tripleTotals.set(kt, (tripleTotals.get(kt) ?? 0) + r.count);
  }

  const flowLinks = [];
  for (const [key, val] of linkTotals.entries()) {
    const [from, to] = key.split('\u0000');
    const col0 = CALLER_ORDER.includes(from);
    const tone = col0 ? CHECK_TONES[/** @type {keyof typeof CHECK_TONES} */ (to)] : DEST_TONES[/** @type {keyof typeof DEST_TONES} */ (to)];
    flowLinks.push({ id: `${from}->${to}`, from, to, val, tone });
  }

  const usedIds = new Set(flowLinks.flatMap((l) => [l.from, l.to]));
  const flowNodes = [
    ...CALLER_ORDER.filter((id) => usedIds.has(id)).map((id) => ({ id, col: 0, tone: CALLER_TONES[/** @type {keyof typeof CALLER_TONES} */ (id)] })),
    ...CHECK_ORDER.filter((id) => usedIds.has(id)).map((id) => ({ id, col: 1, tone: CHECK_TONES[/** @type {keyof typeof CHECK_TONES} */ (id)] })),
    ...DEST_ORDER.filter((id) => usedIds.has(id)).map((id) => ({ id, col: 2, tone: DEST_TONES[/** @type {keyof typeof DEST_TONES} */ (id)] })),
  ];

  const flowTableRows = [...tripleTotals.entries()]
    .map(([key, count]) => {
      const [caller, check, dest] = key.split('\u0000');
      return { caller, check, dest, count };
    })
    .sort((a, b) => b.count - a.count || a.caller.localeCompare(b.caller));

  /** @type {Map<string, { host: string, count: number, lastHour: number }>} */
  const signerMap = new Map();
  for (const s of signers) {
    if (!inRange(s.hour, bounds)) continue;
    const found = signerMap.get(s.host);
    if (found) {
      found.count += s.count;
      if (s.hour > found.lastHour) found.lastHour = s.hour;
    } else {
      signerMap.set(s.host, { host: s.host, count: s.count, lastHour: s.hour });
    }
  }
  const signerRows = [...signerMap.values()]
    .sort((a, b) => b.count - a.count || b.lastHour - a.lastHour || a.host.localeCompare(b.host))
    .map((s) => ({ host: plainHost(s.host), lastIso: utcHourStamp(hourStart(s.lastHour)), count: s.count }));

  /** @type {Map<string, { host: string, form: string, count: number, lastHour: number }>} */
  const unvMap = new Map();
  let failedTotal = 0;
  for (const u of unvWin) {
    failedTotal += u.count;
    const key = `${u.host}\u0000${u.form}`;
    const found = unvMap.get(key);
    if (found) {
      found.count += u.count;
      if (u.hour > found.lastHour) found.lastHour = u.hour;
    } else {
      unvMap.set(key, { host: u.host, form: u.form, count: u.count, lastHour: u.hour });
    }
  }
  const failedRows = [...unvMap.values()]
    .sort((a, b) => b.count - a.count || b.lastHour - a.lastHour || a.host.localeCompare(b.host))
    .map((u) => ({
      host: plainHost(u.host),
      form: u.form,
      formLabel: FAILED_FORM_LABELS[/** @type {keyof typeof FAILED_FORM_LABELS} */ (u.form)] ?? u.form,
      lastIso: utcHourStamp(hourStart(u.lastHour)),
      count: u.count,
    }));

  const mcpFiltered = mcp.filter((m) => includeSteward || !m.self);
  const mcpMethodWin = new Map();
  const mcpClientMap = new Map();
  for (const m of mcpFiltered) {
    if (m.kind === 'method' && m.method && inRange(m.hour, bounds)) {
      mcpMethodWin.set(m.method, (mcpMethodWin.get(m.method) ?? 0) + m.count);
    }
    if (m.kind === 'client' && m.name && inRange(m.hour, bounds)) {
      mcpClientMap.set(m.name, (mcpClientMap.get(m.name) ?? 0) + m.count);
    }
  }
  const mcpMethods = [...MCP_METHODS, OTHER_MCP_METHOD].map((method) => ({
    method,
    count: mcpMethodWin.get(method) ?? 0,
  }));
  const mcpClients = [...mcpClientMap.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

  const a2aFiltered = a2a.filter((a) => includeSteward || !a.self);
  const a2aSkillWin = new Map();
  const a2aMethodWin = new Map();
  const a2aTiers = { fast: 0, deep: 0 };
  for (const a of a2aFiltered) {
    if (a.kind === 'skill' && inRange(a.hour, bounds)) {
      a2aSkillWin.set(a.value, (a2aSkillWin.get(a.value) ?? 0) + a.count);
    }
    if (a.kind === 'method' && inRange(a.hour, bounds)) {
      a2aMethodWin.set(a.value, (a2aMethodWin.get(a.value) ?? 0) + a.count);
    }
    if (a.kind === 'tier' && inRange(a.hour, bounds)) {
      if (a.value === 'fast') a2aTiers.fast += a.count;
      else if (a.value === 'deep') a2aTiers.deep += a.count;
    }
  }
  const a2aSkills = A2A_SKILLS_COUNTED.map((value) => ({
    value,
    count: a2aSkillWin.get(value) ?? 0,
  }));
  const a2aMethods = A2A_METHOD_VALUES.map((value) => ({
    value,
    count: a2aMethodWin.get(value) ?? 0,
  })).filter((m) => m.count > 0);

  /** @type {Map<string, { name: string, count: number, verified: number, states: Set<string> }>} */
  const clientMap = new Map();
  for (const r of winRows) {
    const label = verificationLabel(r.verification) || 'unverified';
    const isVer = r.verification === 'signed' || r.verification === 'ip-verified';
    const found = clientMap.get(r.family);
    if (found) {
      found.count += r.count;
      if (isVer) found.verified += r.count;
      found.states.add(label);
    } else {
      clientMap.set(r.family, { name: r.family, count: r.count, verified: isVer ? r.count : 0, states: new Set([label]) });
    }
  }
  const allClients = [...clientMap.values()]
    .map((c) => {
      const verifiedPct = c.count > 0 ? Math.round((c.verified / c.count) * 100) : 0;
      const ver = c.states.size === 1 ? [...c.states][0] : `mixed (${verifiedPct}% verified)`;
      return {
        name: c.name,
        ver,
        verified: c.count > 0 && c.verified === c.count,
        count: c.count,
        sharePct: requests > 0 ? Math.round((c.count / requests) * 100) : 0,
      };
    })
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  const clients = allClients.filter((c) => clientKind(c.name) !== 'unknown');
  const unnamedRows = allClients.filter((c) => clientKind(c.name) === 'unknown');
  const unnamedTotal = unnamedRows.reduce((s, c) => s + c.count, 0);
  const unnamedClients = {
    total: unnamedTotal,
    sharePct: requests > 0 ? Math.round((unnamedTotal / requests) * 100) : 0,
    rows: unnamedRows.map(({ name, count, sharePct }) => ({ name, count, sharePct })),
  };

  return {
    headline,
    buckets: cleanBuckets,
    peak,
    surfaces,
    flow: { nodes: flowNodes, links: flowLinks, tableRows: flowTableRows },
    signers: signerRows,
    failedSigners: { total: failedTotal, rows: failedRows },
    mcp: { methods: mcpMethods, clients: mcpClients },
    a2a: { skills: a2aSkills, methods: a2aMethods, tiers: a2aTiers },
    clients,
    unnamedClients,
  };
}

/**
 * @param {Array<{ hour: number | null, event: string, family: string, path: string, verification: string, count: number }>} rows
 * @param {number} nowHour
 * @param {boolean} includeSteward
 * @param {Array<{ hour: number, host: string, form: string, count: number }>} unverified
 */
function buildRecentHours(rows, nowHour, includeSteward, unverified) {
  const dayBounds = windowBounds('24h', nowHour);
  const filteredRows = rows.filter((r) => r.hour !== null && (includeSteward || !isSelfAuditFamily(r.family)));
  /** @type {Map<number, { hour: number, iso: string, total: number, failedTotal: number, rows: Array<{ client: string, ver: string, event: string, path: string, count: number }> }>} */
  const hourMap = new Map();
  for (const r of filteredRows) {
    const h = /** @type {number} */ (r.hour);
    if (!inRange(h, dayBounds)) continue;
    let bucket = hourMap.get(h);
    if (!bucket) {
      bucket = { hour: h, iso: utcStamp(hourStart(h)), total: 0, failedTotal: 0, rows: [] };
      hourMap.set(h, bucket);
    }
    bucket.total += r.count;
    bucket.rows.push({
      client: r.family,
      ver: verificationLabel(r.verification) || 'unverified',
      event: r.event,
      path: r.path,
      count: r.count,
    });
  }
  for (const u of unverified) {
    if (!inRange(u.hour, dayBounds)) continue;
    let bucket = hourMap.get(u.hour);
    if (!bucket) {
      bucket = { hour: u.hour, iso: utcStamp(hourStart(u.hour)), total: 0, failedTotal: 0, rows: [] };
      hourMap.set(u.hour, bucket);
    }
    bucket.failedTotal += u.count;
    bucket.rows.push({
      client: plainHost(u.host),
      ver: FAILED_FORM_LABELS[/** @type {keyof typeof FAILED_FORM_LABELS} */ (u.form)] ?? u.form,
      event: 'failed-sig',
      path: 'Signature-Agent failed',
      count: u.count,
    });
  }
  return [...hourMap.values()]
    .sort((a, b) => b.hour - a.hour)
    .map(({ iso, total, failedTotal, rows: hRows }) => ({
      iso,
      total,
      failedTotal,
      rows: hRows.sort((a, b) => b.count - a.count || a.client.localeCompare(b.client)),
    }));
}

/**
 * @param {Array<{ hour: number | null, event: string, family: string, path: string, verification: string, count: number }>} rows
 * @param {Date} now
 * @param {{ signers?: Array<{ hour: number, host: string, count: number }>, unverified?: Array<{ hour: number, host: string, form: string, count: number }>, mcp?: Array<{ hour: number, kind: string, method?: string, name?: string, protocolVersion?: string, count: number, self?: true }>, a2a?: Array<{ hour: number, kind: string, value: string, count: number, self?: true }> }} [extra]
 */
export function buildActivityView(rows, now, { signers = [], unverified = [], mcp = [], a2a = [] } = {}) {
  const nowHour = epochHour(now);
  const windows = /** @type {Record<'24h' | '7d' | '30d', { stewardDelta: number, external: ReturnType<typeof buildVariant>, all: ReturnType<typeof buildVariant> }>} */ ({});

  for (const win of ACTIVITY_WINDOWS) {
    const bounds = windowBounds(win, nowHour);
    const stewardDelta = rows
      .filter((r) => r.hour !== null && isSelfAuditFamily(r.family) && inRange(r.hour, bounds))
      .reduce((s, r) => s + r.count, 0);
    windows[win] = {
      stewardDelta,
      external: buildVariant(rows, win, nowHour, false, signers, unverified, mcp, a2a),
      all: buildVariant(rows, win, nowHour, true, signers, unverified, mcp, a2a),
    };
  }

  return {
    renderedIso: utcStamp(now),
    counted: rows.length > 0 || unverified.length > 0,
    windows,
    recentHours: {
      external: buildRecentHours(rows, nowHour, false, unverified),
      all: buildRecentHours(rows, nowHour, true, unverified),
    },
  };
}
