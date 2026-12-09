import fs from 'node:fs/promises';
import path from 'node:path';
import { COLLECTIONS, SITE_DIR, postRelPath, type Collection } from '../config.js';
import { loadAll, readPieceMeta } from './study.js';
import { AMBER, CYAN, DIM, GREEN, paint } from './render-report.js';
import { computeDeterministicTells, DETERMINISTIC_TELLS, LLM_JUDGED_TELLS } from './tells.js';

type DeterministicTellCategory =
  | 'EM_DASH_DENSITY'
  | 'STOCK_TRANSITIONS'
  | 'RULE_OF_THREE'
  | 'LIST_INFLATION'
  | 'UNIFORM_RHYTHM';

const DETERMINISTIC_TELL_LIST = DETERMINISTIC_TELLS as readonly DeterministicTellCategory[];

const FIXTURE = /smoke-test|fixture/;

export interface CorpusScanRow {
  collection: Collection;
  slug: string;
  provenance: string;
  words: number;
  tellCounts: Record<DeterministicTellCategory, number>;
  tellsPer100: Record<DeterministicTellCategory, number> | null;
}

async function collectionSlugs(collection: Collection): Promise<string[]> {
  const dir = path.join(SITE_DIR, 'src', 'content', collection);
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return [];
  }
  return entries
    .filter((f) => f.endsWith('.md'))
    .map((f) => f.slice(0, -3))
    .filter((slug) => !FIXTURE.test(slug));
}

export async function scanCorpusDeterministic(): Promise<CorpusScanRow[]> {
  const studyPieces = await loadAll();
  const provenanceOf = new Map<string, string>();
  for (const p of studyPieces) provenanceOf.set(`${p.collection}/${p.slug}`, p.provenance);

  const rows: CorpusScanRow[] = [];
  for (const collection of COLLECTIONS) {
    const slugs = await collectionSlugs(collection);
    for (const slug of slugs) {
      const file = postRelPath(slug, collection);
      const text = await fs.readFile(path.join(SITE_DIR, file), 'utf8');
      const { words } = await readPieceMeta(collection, slug);

      const tellCounts = Object.fromEntries(DETERMINISTIC_TELL_LIST.map((c) => [c, 0])) as Record<
        DeterministicTellCategory,
        number
      >;
      for (const f of computeDeterministicTells(text)) {
        tellCounts[f.category as DeterministicTellCategory] += 1;
      }

      const tellsPer100 =
        words > 0
          ? (Object.fromEntries(
              DETERMINISTIC_TELL_LIST.map((c) => [c, Number(((tellCounts[c] / words) * 100).toFixed(3))]),
            ) as Record<DeterministicTellCategory, number>)
          : null;

      rows.push({
        collection,
        slug,
        provenance: provenanceOf.get(`${collection}/${slug}`) ?? 'unlabelled',
        words,
        tellCounts,
        tellsPer100,
      });
    }
  }

  return rows;
}

const PROVENANCE_ORDER = ['human', 'mixed', 'ai'];
const PROVENANCE_COLOR: Record<string, string> = { human: GREEN, mixed: CYAN, ai: AMBER };

export function groupByProvenance(rows: CorpusScanRow[]): Map<string, CorpusScanRow[]> {
  const groups = new Map<string, CorpusScanRow[]>();
  for (const row of rows) {
    if (!groups.has(row.provenance)) groups.set(row.provenance, []);
    groups.get(row.provenance)!.push(row);
  }
  const known = PROVENANCE_ORDER.filter((p) => groups.has(p));
  const rest = [...groups.keys()].filter((p) => !PROVENANCE_ORDER.includes(p)).sort();
  const ordered = new Map<string, CorpusScanRow[]>();
  for (const key of [...known, ...rest]) ordered.set(key, groups.get(key)!);
  return ordered;
}

export const DETERMINISTIC_TELL_ABBR: Record<DeterministicTellCategory, string> = {
  EM_DASH_DENSITY: 'EMD',
  STOCK_TRANSITIONS: 'STK',
  RULE_OF_THREE: 'R3',
  LIST_INFLATION: 'LST',
  UNIFORM_RHYTHM: 'UNI',
};

function fmt(n: number): string {
  return n.toFixed(2);
}

export function renderCorpusScan(rows: CorpusScanRow[]): string {
  const lines: string[] = [];
  const groups = groupByProvenance(rows);

  const header =
    `  ${'piece'.padEnd(35)}  ${'coll'.padEnd(9)}  ${'words'.padStart(5)}  ` +
    DETERMINISTIC_TELL_LIST.map((c) => DETERMINISTIC_TELL_ABBR[c].padStart(6)).join(' ');

  lines.push('');
  lines.push(
    paint(
      '  === Free deterministic scan: 5 tells / 100 words, NO API call, grouped by provenance ===',
      DIM,
    ),
  );
  lines.push('');
  lines.push(paint(header, DIM));

  for (const [provenance, groupRows] of groups) {
    const color = PROVENANCE_COLOR[provenance] ?? DIM;
    lines.push('');
    lines.push(paint(`  -- ${provenance.toUpperCase()} (n=${groupRows.length}) --`, color));
    for (const row of groupRows) {
      const cells = DETERMINISTIC_TELL_LIST.map((c) =>
        row.tellsPer100 ? fmt(row.tellsPer100[c]).padStart(6) : '   n/a',
      );
      lines.push(
        `  ${row.slug.slice(0, 35).padEnd(35)}  ${row.collection.padEnd(9)}  ` +
          `${String(row.words).padStart(5)}  ` +
          cells.join(' '),
      );
    }
  }

  lines.push('');
  lines.push(
    paint(
      `  LLM-only — not measured here: ${LLM_JUDGED_TELLS.join(', ')}.`,
      DIM,
    ),
  );
  lines.push(
    paint('  Zero Anthropic API calls made. Densities only (per 100 words), never raw counts.', DIM),
  );
  return lines.join('\n');
}
