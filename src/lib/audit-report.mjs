export const GROUPS = [
  { id: 'crawlability', label: 'Crawlability', summary: 'What the site says an agent may do.' },
  { id: 'discovery', label: 'Discovery', summary: 'What an agent can find without being told where to look.' },
  { id: 'content-access', label: 'Content access', summary: 'Whether the content comes back in a form a model can read.' },
];

const SEVERITY_ORDER = { high: 0, medium: 1, low: 2 };

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * @param {string} status
 * @returns {'Pass' | 'Fail' | 'N/A'}
 */
export function statusWord(status) {
  if (status === 'pass') return 'Pass';
  if (status === 'fail') return 'Fail';
  return 'N/A';
}

export function statusKind(status) {
  if (status === 'pass') return 'pass';
  if (status === 'fail') return 'fail';
  return 'na';
}

/**
 * @param {Date} at
 */
export function formatDate(at) {
  const day = String(at.getUTCDate()).padStart(2, '0');
  return `${day} ${MONTHS[at.getUTCMonth()]} ${at.getUTCFullYear()}`;
}

export function formatTime(at) {
  return `${String(at.getUTCHours()).padStart(2, '0')}:${String(at.getUTCMinutes()).padStart(2, '0')}`;
}

export function formatSeconds(ms) {
  return (Math.round(ms / 100) / 10).toFixed(1);
}

/**
 * @param {Date} ranAt
 * @param {Date} now
 */
export function isAged(ranAt, now) {
  return utcHour(ranAt) !== utcHour(now);
}

export function utcHour(at) {
  return at.toISOString().slice(0, 13);
}

/**
 * @param {Date} now
 */
export function secondsLeftInHour(now) {
  const nextHour = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
    now.getUTCHours() + 1,
  );
  return Math.max(1, Math.ceil((nextHour - now.getTime()) / 1000));
}

/**
 * @param {{ checks?: Array<{ status: string, observed?: string, evidence?: Array<{ status?: number }> }>, notes?: string[] }} audit
 * @param {{ budgetExhausted: string, robotsDisallowsAuditor: string, privateAddress: string, embeddedCredentials: string, unsupportedScheme: string }} markers
 * @returns {'timeout' | 'bad-address' | 'refused' | null}
 */
export function classifyRunFailure(audit, markers) {
  const checks = audit?.checks ?? [];
  const notes = audit?.notes ?? [];

  if (notes.some((note) => note.includes(markers.robotsDisallowsAuditor))) {
    return 'refused';
  }

  const answered = checks.some((check) =>
    (check.evidence ?? []).some((entry) => typeof entry.status === 'number'),
  );
  if (answered) return null;

  const observed = checks.map((check) => check.observed ?? '').join(' | ');
  if (observed.includes(markers.budgetExhausted)) return 'timeout';
  if (
    observed.includes(markers.privateAddress) ||
    observed.includes(markers.embeddedCredentials) ||
    observed.includes(markers.unsupportedScheme)
  ) {
    return 'bad-address';
  }
  return 'refused';
}

/**
 * @param {any} audit
 * @param {Date} now
 */
export function reportView(audit, now) {
  const checks = audit.checks ?? [];
  const finishedAt = new Date(audit.finishedAt);

  const groups = GROUPS.map((group) => {
    const mine = checks.filter((check) => check.category === group.id);
    const passed = mine.filter((check) => check.status === 'pass').length;
    const checked = mine.filter((check) => check.status === 'pass' || check.status === 'fail').length;
    return {
      ...group,
      checks: mine.map(rowView),
      counts: {
        checked,
        passed,
        failed: checked - passed,
        na: mine.length - checked,
      },
    };
  }).filter((group) => group.checks.length > 0);

  const fixes = checks
    .filter((check) => check.status === 'fail')
    .map((check, index) => ({ check, index }))
    .sort(
      (a, b) =>
        (SEVERITY_ORDER[a.check.severity] ?? 3) - (SEVERITY_ORDER[b.check.severity] ?? 3) ||
        a.index - b.index,
    )
    .map(({ check }) => ({
      ...rowView(check),
      group: GROUPS.find((group) => group.id === check.category)?.label ?? check.category,
      fix: check.fix ?? '',
      evidence: (check.evidence ?? []).map(evidenceView),
    }));

  return {
    origin: audit.target?.origin ?? '',
    ranDate: formatDate(finishedAt),
    ranTime: formatTime(finishedAt),
    requests: audit.requests ?? 0,
    seconds: formatSeconds(audit.durationMs ?? 0),
    passed: checks.filter((check) => check.status === 'pass').length,
    total: checks.filter((check) => check.status === 'pass' || check.status === 'fail').length,
    errored: checks.filter((check) => check.status === 'error').length,
    aged: isAged(finishedAt, now),
    groups,
    fixes,
    checks: checks.map(rowView),
    notes: audit.notes ?? [],
    toolName: audit.tool?.name ?? 'steward-audit',
    toolVersion: audit.tool?.version ?? '',
    generatedDate: formatDate(finishedAt),
    generatedTime: formatTime(finishedAt),
  };
}

function rowView(check) {
  return {
    id: check.id,
    title: check.title,
    observed: check.observed ?? '',
    severity: check.severity ?? 'low',
    status: statusWord(check.status),
    kind: statusKind(check.status),
  };
}

function evidenceView(entry) {
  return {
    url: entry.url ?? '',
    status: entry.status === undefined ? '' : String(entry.status),
    headers: Object.entries(entry.headers ?? {}).map(([name, value]) => `${name}: ${value}`),
    excerpt: entry.excerpt ?? '',
    note: entry.note ?? '',
  };
}
