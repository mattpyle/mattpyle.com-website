import { getCollection, type CollectionEntry } from 'astro:content';
import { FIX_LOG } from './fix-log-name';
import { REPO_URL } from '../data/profile-links.mjs';

export { FIX_LOG, FIX_TYPE_LABEL, FIX_DATE_LABEL } from './fix-log-name';

export type Fix = CollectionEntry<'fixes'>;

export const fixUrl = (fix: Fix) => `${FIX_LOG.path}${fix.data.slug}/`;
export const prUrl = (number: number) => `${REPO_URL}/pull/${number}`;

export const TYPE_LABEL: Record<Fix['data']['type'], string> = {
  seo: 'search',
  'agent-readiness': 'agent readiness',
  content: 'content',
  ux: 'usability',
  accessibility: 'accessibility',
  feature: 'feature',
};

export const fixTime = (fix: Fix): Date => fix.data.verified ?? fix.data.changes[0].opened;

export function compareFixes(a: Fix, b: Fix): number {
  const byTime = fixTime(b).getTime() - fixTime(a).getTime();
  if (byTime !== 0) return byTime;
  return Number(b.data.key.slice(3)) - Number(a.data.key.slice(3));
}

export async function getFixesNewest(): Promise<Fix[]> {
  return (await getCollection('fixes')).sort(compareFixes);
}

const ZONE = 'America/Vancouver';

export function fixDate(date: Date): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { day: '2-digit', month: 'short', year: 'numeric', timeZone: ZONE })
      .formatToParts(date)
      .map((part) => [part.type, part.value]),
  );
  return `${p.day} ${p.month} ${p.year}`;
}

export const fixYear = (date: Date): string => fixDate(date).slice(-4);

const NUMBER_LIKE = /^[\d.,]+( ?(%|px|ms|s|of [\d.,]+|\/[\d.,]+))?$/;

export function isWordedMeasure(m: { before: string; after: string; quoted: boolean }): boolean {
  return m.quoted || !(NUMBER_LIKE.test(m.before.trim()) && NUMBER_LIKE.test(m.after.trim()));
}
