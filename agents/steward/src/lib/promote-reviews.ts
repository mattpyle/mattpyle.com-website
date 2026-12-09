import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DRAFT_REVIEWS_DIR,
  REPO_ROOT,
  REVIEWS_DIR,
  SITE_DIR,
  postRelPath,
  type Collection,
} from '../config.js';
import { parseFrontmatter } from './frontmatter.js';
import { log } from './logger.js';

const COLLECTIONS: readonly Collection[] = ['writing', 'changelog'];

export interface PromotedReview {
  collection: Collection;
  slug: string;
  from: string;
  to: string;
  files: string[];
}

export interface PromoteReviewsResult {
  promoted: PromotedReview[];
  held: { collection: Collection; slug: string; reason: string }[];
}

const rel = (p: string) => path.relative(REPO_ROOT, p).split(path.sep).join('/');

async function isPublished(collection: Collection, slug: string): Promise<boolean | null> {
  let raw: string;
  try {
    raw = await fs.readFile(path.join(SITE_DIR, postRelPath(slug, collection)), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  return parseFrontmatter(raw).data?.draft !== true;
}

async function movePromoted(collection: Collection, slug: string): Promise<PromotedReview> {
  const from = path.join(DRAFT_REVIEWS_DIR, collection, slug);
  const to = path.join(REVIEWS_DIR, collection, slug);
  await fs.mkdir(to, { recursive: true });

  const names = (await fs.readdir(from, { withFileTypes: true }))
    .filter((e) => e.isFile())
    .map((e) => e.name);

  for (const name of names) {
    await fs.copyFile(path.join(from, name), path.join(to, name));
    await fs.unlink(path.join(from, name));
  }

  await fs.rmdir(from).catch(() => {});

  return { collection, slug, from: rel(from), to: rel(to), files: names.sort() };
}

export async function promoteReviews(): Promise<PromoteReviewsResult> {
  const promoted: PromotedReview[] = [];
  const held: PromoteReviewsResult['held'] = [];

  for (const collection of COLLECTIONS) {
    let slugs: string[];
    try {
      slugs = (await fs.readdir(path.join(DRAFT_REVIEWS_DIR, collection), { withFileTypes: true }))
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
    } catch {
      continue;
    }

    for (const slug of slugs.sort()) {
      const published = await isPublished(collection, slug);
      if (published === null) {
        held.push({
          collection,
          slug,
          reason: `no post at \`${postRelPath(slug, collection)}\` — nothing says it shipped`,
        });
        continue;
      }
      if (!published) {
        held.push({ collection, slug, reason: 'still `draft: true`' });
        continue;
      }
      promoted.push(await movePromoted(collection, slug));
    }
  }

  if (promoted.length > 0) {
    log.info(
      { promoted: promoted.map((p) => `${p.collection}/${p.slug}`) },
      'held reviews promoted into the public dataset',
    );
  }
  return { promoted, held };
}
