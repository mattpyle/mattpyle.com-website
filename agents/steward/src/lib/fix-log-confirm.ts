import { entryFileText, type FindingFacts } from './fix-log-rules.js';
import { parseFrontmatter } from './frontmatter.js';

export const CONFIRMED_FIELDS: readonly string[] = ['status', 'confirmedBy', 'verified', 'changes', 'checks'];

export interface EntryChange {
  number: number;
  title: string;
  opened: string;
  merged?: string;
}

export interface ConfirmInput {
  facts: FindingFacts;
  pr: EntryChange;
  mergedAt?: (number: number) => string | null | undefined;
}

export type ConfirmedEntry =
  | { state: 'confirmed'; text: string }
  | { state: 'already'; reason: string }
  | { state: 'unverified'; reason: string };

interface Parsed {
  data: Record<string, any>;
  story: string;
}

function parse(text: string): Parsed {
  const { data, content } = parseFrontmatter(text.replace(/\r\n/g, '\n')) as { data: Record<string, any>; content: string };
  return { data, story: content };
}

function plainValue(value: unknown): unknown {
  if (value instanceof Date) {
    const iso = value.toISOString();
    return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso;
  }
  return value;
}

export function confirmedFor(data: Record<string, any>, number: number): boolean {
  const changes: Array<Record<string, unknown>> = Array.isArray(data.changes) ? data.changes : [];
  return Boolean(data.verified) && changes.some((c) => Number(c?.number) === number && Boolean(c?.merged));
}

export function confirmEntry(entryText: string, input: ConfirmInput): ConfirmedEntry {
  const { facts, pr } = input;
  if (!facts.verified) return { state: 'unverified', reason: 'the finding holds no verification on production' };
  const { data, story } = parse(entryText);
  if (confirmedFor(data, pr.number) && same(data.verified, facts.verified)) {
    return { state: 'already', reason: `the entry is already confirmed for PR ${pr.number} by this verify` };
  }

  const listed: EntryChange[] = (Array.isArray(data.changes) ? data.changes : []).map((c: Record<string, unknown>) => {
    const change: EntryChange = { number: Number(c.number), title: String(c.title ?? ''), opened: String(plainValue(c.opened) ?? '') };
    const merged = c.merged ? String(plainValue(c.merged)) : Number(c.number) === pr.number ? pr.merged : input.mergedAt?.(Number(c.number)) ?? undefined;
    if (merged) change.merged = merged;
    return change;
  });
  if (!listed.some((c) => c.number === pr.number)) listed.push({ ...pr });

  const confirmed: Record<string, unknown> = {
    status: facts.status,
    confirmedBy: facts.confirmedBy,
    verified: facts.verified,
    changes: listed,
    checks: facts.checks,
  };
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    out[key] = key in confirmed ? confirmed[key] : plainValue(value);
    if (key === 'approved' && !('verified' in data)) out.verified = confirmed.verified;
  }
  for (const key of CONFIRMED_FIELDS) if (!(key in out)) out[key] = confirmed[key];
  return { state: 'confirmed', text: entryFileText(out, story) };
}

export type AttemptChange = { state: 'added'; text: string } | { state: 'listed' };

export function addAttemptChange(entryText: string, change: EntryChange): AttemptChange {
  const { data, story } = parse(entryText);
  const listed: Array<Record<string, unknown>> = Array.isArray(data.changes) ? data.changes : [];
  if (listed.some((c) => Number(c?.number) === change.number)) return { state: 'listed' };
  const changes = [
    ...listed.map((c) => Object.fromEntries(Object.entries(c ?? {}).map(([k, v]) => [k, plainValue(v)]))),
    { number: change.number, title: change.title, opened: change.opened },
  ];
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) out[key] = key === 'changes' ? changes : plainValue(value);
  if (!('changes' in out)) out.changes = changes;
  return { state: 'added', text: entryFileText(out, story) };
}

function comparable(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}([T ][\d:.]+Z?)?$/.test(value)) {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? value : d.toISOString();
  }
  if (Array.isArray(value)) return value.map(comparable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, comparable(v)]));
  }
  return value;
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(comparable(a)) === JSON.stringify(comparable(b));

export function confirmationDiffRefusal(baseText: string, headText: string): string | null {
  let base: Parsed;
  let head: Parsed;
  try {
    base = parse(baseText);
    head = parse(headText);
  } catch (err) {
    return `the entry's frontmatter does not parse: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (base.story.trim() !== head.story.trim()) return 'the story changed';
  const keys = new Set([...Object.keys(base.data), ...Object.keys(head.data)]);
  const changed = [...keys].filter((k) => !CONFIRMED_FIELDS.includes(k) && !same(base.data[k], head.data[k]));
  if (changed.length > 0) return `fields outside the confirmed ones changed: ${changed.join(', ')}`;
  const was: Array<Record<string, unknown>> = Array.isArray(base.data.changes) ? base.data.changes : [];
  const now: Array<Record<string, unknown>> = Array.isArray(head.data.changes) ? head.data.changes : [];
  if (now.length < was.length) return 'a pull request was removed from changes';
  for (let i = 0; i < was.length; i++) {
    const before = was[i] ?? {};
    const after = now[i] ?? {};
    const { merged: mergedBefore, ...restBefore } = before;
    const { merged: mergedAfter, ...restAfter } = after;
    if (!same(restBefore, restAfter)) return `changes[${i}] changed beyond its merge time`;
    if (mergedBefore !== undefined && !same(mergedBefore, mergedAfter)) return `changes[${i}].merged changed`;
  }
  return null;
}

export function confirmationBranch(key: string, prNumber: number, verified: string): string {
  const stamp = new Date(verified).toISOString().slice(0, 19).replace(/[-:]/g, '');
  return `steward/fix-log-confirm-${key.toLowerCase()}-pr${prNumber}-${stamp.toLowerCase()}`;
}
