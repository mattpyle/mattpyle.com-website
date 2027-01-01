import fs from 'node:fs/promises';
import path from 'node:path';
import { DRAFT_REVIEWS_DIR, REVIEWS_DIR, SITE_DIR, postRelPath } from '../config.js';
import { parseFrontmatter } from './frontmatter.js';
import { ReviewReport, type Collection } from './report.js';
import {
  FORMAT_DRIVEN_TELLS,
  TELL_CATEGORIES,
  VOICE_DRIVEN_TELLS,
  type TellCategory,
} from './tells.js';

export interface ReviewStat {
  slug: string;
  collection: Collection;
  mode: 'gate' | 'audit';
  qualifies: boolean;
  ePrimeHits: number;
  words: number;
  ePrimePer100: number | null;

  aiLikenessScore: number | null;
  tellCounts: Record<TellCategory, number> | null;
  tellsPer100: Record<TellCategory, number> | null;
  tellTotalPer100: number | null;
  voiceTellsPer100: number | null;
  formatTellsPer100: number | null;
}

export const FIXTURE = /smoke-test|fixture/;

export interface TellSummary {
  tellsPer100: Record<TellCategory, number> | null;
  tellTotalPer100: number | null;
  voiceTellsPer100: number | null;
  formatTellsPer100: number | null;
}

export function summariseTells(
  tellCounts: Record<TellCategory, number> | null,
  words: number | null,
): TellSummary {
  const none: TellSummary = {
    tellsPer100: null,
    tellTotalPer100: null,
    voiceTellsPer100: null,
    formatTellsPer100: null,
  };
  if (!tellCounts || !words || words <= 0) return none;

  const per100 = (n: number): number => Number(((n / words) * 100).toFixed(3));
  const sumOf = (cats: readonly TellCategory[]): number =>
    cats.reduce((acc, c) => acc + (tellCounts[c] ?? 0), 0);

  return {
    tellsPer100: Object.fromEntries(
      TELL_CATEGORIES.map((c) => [c, per100(tellCounts[c] ?? 0)]),
    ) as Record<TellCategory, number>,
    tellTotalPer100: per100(sumOf(TELL_CATEGORIES)),
    voiceTellsPer100: per100(sumOf(VOICE_DRIVEN_TELLS)),
    formatTellsPer100: per100(sumOf(FORMAT_DRIVEN_TELLS)),
  };
}

async function wordCount(collection: Collection, slug: string): Promise<number | null> {
  try {
    const raw = await fs.readFile(path.join(SITE_DIR, postRelPath(slug, collection)), 'utf8');
    const body = parseFrontmatter(raw).content;
    return body.split(/\s+/).filter(Boolean).length;
  } catch {
    return null;
  }
}

export async function collectStats(): Promise<ReviewStat[]> {
  const stats: ReviewStat[] = [];

  const seen = new Set<string>();
  for (const root of [REVIEWS_DIR, DRAFT_REVIEWS_DIR]) {
   for (const collection of ['writing', 'changelog'] as const) {
    const dir = path.join(root, collection);
    let slugs: string[];
    try {
      slugs = await fs.readdir(dir);
    } catch {
      continue;
    }

    for (const slug of slugs) {
      if (seen.has(`${collection}/${slug}`)) continue;
      const latest = path.join(dir, slug, 'latest.json');
      let parsed;
      try {
        parsed = ReviewReport.parse(JSON.parse(await fs.readFile(latest, 'utf8')));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw new Error(`Could not read the archived report at ${latest}: ${(err as Error).message}`);
      }
      seen.add(`${collection}/${slug}`);

      const ePrimeHits = parsed.passes
        .filter((p) => p.pass === 'vale')
        .flatMap((p) => p.findings)
        .filter((f) => /E-Prime/.test(f.message)).length;

      const words = await wordCount(parsed.collection, parsed.slug);

      const aiPass = parsed.passes.find((p) => p.pass === 'ai_tells');
      const rawScore = aiPass?.metrics?.aiLikenessScore;
      const rawCounts = aiPass?.metrics?.tellCounts as Record<string, number> | undefined;

      const tellCounts = rawCounts
        ? (Object.fromEntries(
            TELL_CATEGORIES.map((c) => [c, rawCounts[c] ?? 0]),
          ) as Record<TellCategory, number>)
        : null;

      const tells = summariseTells(tellCounts, words);

      stats.push({
        slug: parsed.slug,
        collection: parsed.collection,
        mode: parsed.mode,
        qualifies:
          parsed.collection === 'writing' && parsed.mode === 'gate' && !FIXTURE.test(parsed.slug),
        ePrimeHits,
        words: words ?? 0,
        ePrimePer100: words && words > 0 ? Number(((ePrimeHits / words) * 100).toFixed(2)) : null,
        aiLikenessScore: typeof rawScore === 'number' ? rawScore : null,
        tellCounts,
        ...tells,
      });
    }
   }
  }

  return stats.sort((a, b) => a.slug.localeCompare(b.slug));
}
