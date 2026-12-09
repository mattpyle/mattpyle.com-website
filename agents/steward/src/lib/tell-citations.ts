import { parseFrontmatter } from './frontmatter.js';
import { TELL_CATEGORIES, type DeterministicTellFinding, type TellCategory } from './tells.js';

export interface TellCitationGroup {
  category: TellCategory;
  count: number;
  lines: number[];
  per100: number | null;
}

export function bodyWordCount(text: string): number {
  return parseFrontmatter(text).content.split(/\s+/).filter(Boolean).length;
}

export function per100(count: number, words: number): number | null {
  if (!words || words <= 0) return null;
  return Number(((count / words) * 100).toFixed(2));
}

export function citationMessage(category: TellCategory, message: string): string {
  return `${category}: ${message}`;
}

const BY_NAME = new Map<string, TellCategory>(TELL_CATEGORIES.map((c) => [c, c]));

export function categoryOfMessage(message: string): TellCategory | null {
  return BY_NAME.get(message.split(':')[0].trim()) ?? null;
}

function toGroups(byCategory: Map<TellCategory, number[]>, words: number): TellCitationGroup[] {
  return [...byCategory]
    .map(([category, lines]) => ({
      category,
      count: lines.length,
      lines: [...lines].sort((a, b) => a - b),
      per100: per100(lines.length, words),
    }))
    .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category));
}

export function groupTellCitations(
  findings: DeterministicTellFinding[],
  words: number,
): TellCitationGroup[] {
  const byCategory = new Map<TellCategory, number[]>();
  for (const f of findings) {
    if (!byCategory.has(f.category)) byCategory.set(f.category, []);
    byCategory.get(f.category)!.push(f.line);
  }
  return toGroups(byCategory, words);
}

export function groupArchivedCitations(
  findings: { message: string; line?: number }[],
  words: number,
): TellCitationGroup[] {
  const byCategory = new Map<TellCategory, number[]>();
  for (const f of findings) {
    const category = categoryOfMessage(f.message);
    if (!category || typeof f.line !== 'number') continue;
    if (!byCategory.has(category)) byCategory.set(category, []);
    byCategory.get(category)!.push(f.line);
  }
  return toGroups(byCategory, words);
}

export function formatTellGroup(group: TellCitationGroup): string {
  const density = group.per100 === null ? '—' : group.per100.toFixed(2);
  return (
    `${String(group.count).padStart(3)}  ${density.padStart(5)}/100w  ${group.category.padEnd(18)}` +
    `  lines ${group.lines.join(', ')}`
  );
}
