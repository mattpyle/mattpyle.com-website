import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  DRAFT_REVIEWS_DIR,
  REVIEWS_DIR,
  SITE_DIR,
  postRelPath,
  resolveArchivePath,
  type Collection,
} from '../config.js';
import { parseFrontmatter } from './frontmatter.js';
import { ReviewReport as ReviewReportSchema, type ReviewReport, type ReviewStateResult } from './report.js';

export async function readArchivedReport(
  state: ReviewStateResult,
): Promise<ReviewReport | null> {
  if (!state.reportPath) return null;

  const candidates = [state.reportPath];
  const migrated = state.reportPath.replace(
    /^(agents\/steward\/reviews)\/(?!writing\/|changelog\/)/,
    '$1/writing/',
  );
  if (migrated !== state.reportPath) candidates.push(migrated);

  const attempted: string[] = [];
  for (const candidate of candidates) {
    const resolved = resolveArchivePath(candidate);
    attempted.push(resolved);
    let raw: string;
    try {
      raw = await readFile(resolved, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw new Error(
        `Could not read the archived report at ${resolved}: ${(err as Error).message}`,
      );
    }
    try {
      return JSON.parse(raw) as ReviewReport;
    } catch (err) {
      throw new Error(
        `The archived report at ${resolved} exists but is not valid JSON: ${(err as Error).message}`,
      );
    }
  }

  throw new Error(
    'The review records an archived report, but no file was found. Tried:\n' +
      attempted.map((p) => `  - ${p}`).join('\n'),
  );
}

export type PostState = 'draft' | 'published' | 'missing';

export async function readPostState(collection: Collection, slug: string): Promise<PostState> {
  const file = path.join(SITE_DIR, postRelPath(slug, collection));
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw new Error(`Could not read ${file}: ${(err as Error).message}`);
  }
  return parseFrontmatter(raw).data.draft === true ? 'draft' : 'published';
}

export function describeMissingReport(
  collection: Collection,
  slug: string,
  state: PostState,
): string {
  const label = `${collection}/${slug}`;
  const audit = `steward audit ${collection} ${slug}`;
  const review = `steward review ${slug}`;

  const lines =
    state === 'missing'
      ? [
          `No report found for ${label}, and no post at \`${postRelPath(slug, collection)}\` either.`,
          `Check the slug and \`--collection\` (\`report\` defaults to writing; \`audit\` takes the collection as a positional argument instead).`,
        ]
      : state === 'draft'
      ? [
          `No report found for ${label}. It is a draft, so review it with \`${review}\`.`,
          `(\`review\` is gate mode and only accepts \`draft: true\`. Once it is published, \`${audit}\` is the one that runs.)`,
        ]
      : [
          `No report found for ${label}. It is published, so audit it with \`${audit}\`.`,
          `(\`review\` is gate mode and refuses anything without \`draft: true\`, so it cannot run against this file.)`,
        ];

  lines.push(
    '`review` and `audit` archive to `reviews/<collection>/<slug>/`; `score` writes to `reviews/_study/` and produces no report.',
  );
  return lines.join('\n  ');
}

export async function readLatestReport(
  collection: Collection,
  slug: string,
): Promise<ReviewReport | null> {
  for (const root of [REVIEWS_DIR, DRAFT_REVIEWS_DIR]) {
    const resolved = path.join(root, collection, slug, 'latest.json');
    let raw: string;
    try {
      raw = await readFile(resolved, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw new Error(
        `Could not read the archived report at ${resolved}: ${(err as Error).message}`,
      );
    }
    try {
      return ReviewReportSchema.parse(JSON.parse(raw));
    } catch (err) {
      throw new Error(
        `The archived report at ${resolved} exists but is not valid JSON, or fails the ReviewReport schema: ${(err as Error).message}`,
      );
    }
  }
  return null;
}
