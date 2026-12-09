import fs from 'node:fs/promises';
import path from 'node:path';
import { DRAFT_REVIEWS_DIR, REPO_ROOT, REVIEWS_DIR } from '../config.js';
import { ReviewReport, reviewIsUnpublished } from '../lib/report.js';
import { log, timed } from '../lib/logger.js';

export interface ArchiveResult {
  reportPath: string;
  latestPath: string;
}

export async function archiveReport(report: ReviewReport): Promise<ArchiveResult> {
  const { result } = await timed('archiveReport', async () => {
    const parsed = ReviewReport.parse(report);
    const held = reviewIsUnpublished(parsed);
    const dir = path.join(held ? DRAFT_REVIEWS_DIR : REVIEWS_DIR, parsed.collection, parsed.slug);
    await fs.mkdir(dir, { recursive: true });

    const hash12 = parsed.contentSha256.slice(0, 12);
    const json = JSON.stringify(parsed, null, 2) + '\n';
    const file = path.join(dir, `${hash12}.json`);
    const latest = path.join(dir, 'latest.json');
    await fs.writeFile(file, json, 'utf8');
    await fs.writeFile(latest, json, 'utf8');

    log.info(
      {
        slug: parsed.slug,
        collection: parsed.collection,
        mode: parsed.mode,
        hash12,
        overall: parsed.overall,
        held,
      },
      held ? 'review archived (held: post is unpublished)' : 'review archived',
    );
    const rel = (p: string) => path.relative(REPO_ROOT, p).split(path.sep).join('/');
    return { reportPath: rel(file), latestPath: rel(latest) };
  });
  return result;
}
