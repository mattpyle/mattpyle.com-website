import { entryFileText } from './fix-log-rules.js';
import { parseFrontmatter } from './frontmatter.js';

export const CONFIRMED_FIELDS: readonly string[] = ['status', 'confirmedBy', 'verified', 'changes', 'checks'];

export interface EntryChange {
  number: number;
  title: string;
  opened: string;
  merged?: string;
}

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
