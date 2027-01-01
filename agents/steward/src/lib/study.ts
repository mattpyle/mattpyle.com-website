import fs from 'node:fs/promises';
import path from 'node:path';
import { REVIEWS_DIR, SITE_DIR, postRelPath } from '../config.js';
import { parseFrontmatter } from './frontmatter.js';
import { AMBER, CYAN, DIM, GREEN, paint } from './render-report.js';
import type { Collection } from './report.js';
import { summariseTells, type TellSummary } from './stats.js';
import { TELL_CATEGORIES, type TellCategory } from './tells.js';

const STUDY_DIR = path.join(REVIEWS_DIR, '_study');

export interface StudyRun {
  run: number;
  aiLikenessScore: number;
  tellCounts: Record<TellCategory, number>;
  durationMs: number;
  rubricSha256: string;
  model: string;
  at: string;
}

export interface StudyPiece {
  collection: Collection;
  slug: string;
  provenance: string;
  draft: boolean;
  words: number;
  runs: StudyRun[];
}

function fileFor(collection: Collection, slug: string): string {
  return path.join(STUDY_DIR, `${collection}__${slug}.json`);
}

export async function readPieceMeta(
  collection: Collection,
  slug: string,
): Promise<{ words: number; draft: boolean }> {
  const raw = await fs.readFile(path.join(SITE_DIR, postRelPath(slug, collection)), 'utf8');
  const parsed = parseFrontmatter(raw);
  return {
    words: parsed.content.split(/\s+/).filter(Boolean).length,
    draft: parsed.data.draft === true,
  };
}

export async function savePiece(piece: StudyPiece): Promise<string> {
  await fs.mkdir(STUDY_DIR, { recursive: true });
  const target = fileFor(piece.collection, piece.slug);
  await fs.writeFile(target, `${JSON.stringify(piece, null, 2)}\n`, 'utf8');
  return target;
}

export async function loadAll(): Promise<StudyPiece[]> {
  let names: string[];
  try {
    names = await fs.readdir(STUDY_DIR);
  } catch {
    return [];
  }
  const pieces: StudyPiece[] = [];
  for (const n of names.filter((f) => f.endsWith('.json'))) {
    pieces.push(JSON.parse(await fs.readFile(path.join(STUDY_DIR, n), 'utf8')) as StudyPiece);
  }
  return pieces;
}

export interface PieceAnalysis {
  piece: StudyPiece;
  scores: number[];
  meanScore: number;
  spread: number;
  stable: boolean;
  meanTellCounts: Record<TellCategory, number>;
  density: TellSummary;
}

export const STABILITY_BOUND = 10;

export function analysePiece(piece: StudyPiece): PieceAnalysis {
  const scores = piece.runs.map((r) => r.aiLikenessScore);
  const meanScore = scores.reduce((a, b) => a + b, 0) / (scores.length || 1);
  const spread = scores.length > 1 ? Math.max(...scores) - Math.min(...scores) : 0;

  const meanTellCounts = Object.fromEntries(
    TELL_CATEGORIES.map((c) => [
      c,
      piece.runs.reduce((acc, r) => acc + (r.tellCounts[c] ?? 0), 0) / (piece.runs.length || 1),
    ]),
  ) as Record<TellCategory, number>;

  return {
    piece,
    scores,
    meanScore: Number(meanScore.toFixed(1)),
    spread,
    stable: spread <= STABILITY_BOUND,
    meanTellCounts,
    density: summariseTells(meanTellCounts, piece.words),
  };
}

export function rankBy<T>(items: T[], score: (t: T) => number): Map<T, number> {
  const sorted = [...items].sort((a, b) => score(b) - score(a));
  const ranks = new Map<T, number>();
  sorted.forEach((item, i) => {
    if (i > 0 && score(item) === score(sorted[i - 1])) {
      ranks.set(item, ranks.get(sorted[i - 1])!);
    } else {
      ranks.set(item, i + 1);
    }
  });
  return ranks;
}

export const PROVENANCE_ORDER = ['human', 'mixed', 'ai'];

export interface ComparisonRow {
  collection: Collection;
  slug: string;
  provenance: string;
  words: number;
  meanScore: number | null;
  tellsPer100: Record<TellCategory, number> | null;
}

export function buildComparisonRows(pieces: StudyPiece[]): ComparisonRow[] {
  return pieces.map((piece) => {
    const analysis = analysePiece(piece);
    return {
      collection: piece.collection,
      slug: piece.slug,
      provenance: piece.provenance,
      words: piece.words,
      meanScore: analysis.scores.length > 0 ? analysis.meanScore : null,
      tellsPer100: analysis.density.tellsPer100,
    };
  });
}

export function groupByProvenance(rows: ComparisonRow[]): Map<string, ComparisonRow[]> {
  const groups = new Map<string, ComparisonRow[]>();
  for (const row of rows) {
    if (!groups.has(row.provenance)) groups.set(row.provenance, []);
    groups.get(row.provenance)!.push(row);
  }
  const known = PROVENANCE_ORDER.filter((p) => groups.has(p));
  const rest = [...groups.keys()].filter((p) => !PROVENANCE_ORDER.includes(p)).sort();
  const ordered = new Map<string, ComparisonRow[]>();
  for (const key of [...known, ...rest]) ordered.set(key, groups.get(key)!);
  return ordered;
}

export const TELL_ABBR: Record<TellCategory, string> = {
  NOT_X_BUT_Y: 'NXY',
  ZINGER_BOLDING: 'ZNG',
  RULE_OF_THREE: 'R3',
  EM_DASH_DENSITY: 'EMD',
  UNIFORM_RHYTHM: 'UNI',
  HEDGED_SYMMETRY: 'HDG',
  STOCK_TRANSITIONS: 'STK',
  LIST_INFLATION: 'LST',
};

export const PROVENANCE_COLOR: Record<string, string> = { human: GREEN, mixed: CYAN, ai: AMBER };

function fmt(n: number): string {
  return n.toFixed(1);
}

export function renderComparison(rows: ComparisonRow[]): string {
  const lines: string[] = [];
  const groups = groupByProvenance(rows);

  const header =
    `  ${'piece'.padEnd(35)}  ${'coll'.padEnd(9)}  ${'words'.padStart(5)}  ${'score'.padStart(5)}  ` +
    TELL_CATEGORIES.map((c) => TELL_ABBR[c].padStart(5)).join(' ');

  lines.push('');
  lines.push(paint('  === Comparison: per-100-words tell density by piece, grouped by provenance ===', DIM));
  lines.push('');
  lines.push(paint(header, DIM));

  for (const [provenance, groupRows] of groups) {
    const color = PROVENANCE_COLOR[provenance] ?? DIM;
    lines.push('');
    lines.push(paint(`  -- ${provenance.toUpperCase()} (n=${groupRows.length}) --`, color));
    for (const row of groupRows) {
      const tells = row.tellsPer100;
      const cells = TELL_CATEGORIES.map((c) => (tells ? fmt(tells[c]).padStart(5) : '  n/a'));
      lines.push(
        `  ${row.slug.slice(0, 35).padEnd(35)}  ${row.collection.padEnd(9)}  ` +
          `${String(row.words).padStart(5)}  ${(row.meanScore === null ? '—' : String(row.meanScore)).padStart(5)}  ` +
          cells.join(' '),
      );
    }
  }

  lines.push('');
  lines.push(paint('  Densities only — raw counts are never compared across collections (see study.ts).', DIM));
  return lines.join('\n');
}
