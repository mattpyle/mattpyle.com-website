export type RecheckOutcome =
  | 'no checks'
  | 'still present'
  | 'resolved'
  | 'could not measure'
  | 'has an open run'
  | 'skipped'
  | 'write failed'
  | 'watching'
  | 'watch stale'
  | 'watch broken'
  | 'not watching'
  | 'no run';

export interface RecheckRow {
  key: string;
  keyShort?: string;
  outcome: RecheckOutcome;
  detail?: string;
  commitSha?: string | null;
}

export interface RecheckFindingsInput {
  repo: string;
  site: string;
}

export interface RecheckFindingsResult {
  site: string;
  at: string;
  rows: RecheckRow[];
}

export const FINDING_OWNED = 'FindingOwned';

export const WATCH_STALE_AFTER_MS = 26 * 60 * 60 * 1000;

const EXPECTED_WATCH_FAILURES: readonly string[] = ['StillPresent', 'NoChecks'];

export interface PendingWatch {
  attempt: number;
  lastStartedAt: string | null;
  lastCompletedAt: string | null;
  scheduledAt: string | null;
  failureType: string | null;
  failureMessage: string | null;
}

export type WatchRun =
  | { state: 'no run' }
  | { state: 'open'; pending: PendingWatch | null; step: string | null };

export function judgeWatch(pending: PendingWatch, nowMs: number): { outcome: 'watching' | 'watch stale' | 'watch broken'; detail: string } {
  const last = pending.lastStartedAt ?? pending.lastCompletedAt ?? (pending.attempt <= 1 ? pending.scheduledAt : null);
  const failure = pending.failureType ? `${pending.failureType}: ${pending.failureMessage ?? 'no message'}` : null;
  if (!last || nowMs - Date.parse(last) >= WATCH_STALE_AFTER_MS) {
    const when = last ? `last attempt ${last}` : `attempt ${pending.attempt} has no time of a last attempt`;
    return { outcome: 'watch stale', detail: failure ? `${when}; ${failure}` : when };
  }
  if (pending.failureType && !EXPECTED_WATCH_FAILURES.includes(pending.failureType)) {
    return { outcome: 'watch broken', detail: failure! };
  }
  return { outcome: 'watching', detail: `last attempt ${last}${pending.failureType ? `, ${pending.failureType}` : ''}` };
}

export function vancouverDay(iso: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Vancouver',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(iso));
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

export function setFrontmatterLiveOn(text: string, day: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`live_on must be YYYY-MM-DD, not ${day}`);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  if (lines[0] !== '---') throw new Error('the finding has no frontmatter block');
  const close = lines.indexOf('---', 1);
  if (close < 0) throw new Error("the finding's frontmatter block is not closed");
  const line = `live_on: ${day}`;
  const byLine = 'live_by: check';
  const find = (field: string, end: number) => lines.findIndex((l, i) => i > 0 && i < end && l.startsWith(`${field}:`));
  let on = find('live_on', close);
  if (on >= 0) {
    lines[on] = line;
  } else {
    let after = -1;
    for (const field of ['importance_reason', 'evidence', 'lives_in']) {
      const at = find(field, close);
      if (at > after) after = at;
    }
    on = after >= 0 ? after + 1 : close;
    lines.splice(on, 0, line);
  }
  for (let i = lines.indexOf('---', 1) - 1; i > 0; i--) {
    if (lines[i].startsWith('live_by:')) {
      lines.splice(i, 1);
      if (i <= on) on--;
    }
  }
  lines.splice(on + 1, 0, byLine);
  return lines.join(eol);
}

export function recheckWorkflowId(site: string, stamp: string): string {
  return `recheck/${site}/${stamp}`;
}

export function summariseRecheck(result: RecheckFindingsResult): string {
  const counts = new Map<RecheckOutcome, number>();
  for (const row of result.rows) counts.set(row.outcome, (counts.get(row.outcome) ?? 0) + 1);
  if (counts.size === 0) return `Findings recheck of ${result.site}: no approved finding to recheck.`;
  const parts = [...counts.entries()].map(([outcome, n]) => `${outcome} ${n}`);
  return `Findings recheck of ${result.site}: ${result.rows.length} approved, ${parts.join(', ')}.`;
}
