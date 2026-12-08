import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readWritingMetadata } from './lib/writing-metadata.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
// platform: the Vercel adapter writes static output to dist/client/; the feeds are not under dist/ itself.
const distDir = `${root}dist/client/`;

// hazard: list every collection with a draft field here; an unlisted collection is never checked.
const COLLECTIONS = [
  { dir: `${root}src/content/writing/`, segment: 'writing' },
  { dir: `${root}src/content/changelog/`, segment: 'changelog' },
];

const FEED_FILES = [
  'llms.txt',
  'llms-full.txt',
  'sitemap-0.xml',
  'sitemap-index.xml',
  'rss.xml',
  'changelog/rss.xml',
];

export function referenceRe(segment, slug) {
  const escaped = `/${segment}/${slug}`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`${escaped}(?![A-Za-z0-9_-])`);
}

export function draftSlugsIn(dir) {
  return [...readWritingMetadata(dir)]
    .filter(([, meta]) => meta.draft)
    .map(([slug]) => slug);
}

export function findLeaks({ collections = COLLECTIONS, dist = distDir, showDrafts = false } = {}) {
  const failures = [];
  let draftCount = 0;

  for (const { dir, segment } of collections) {
    const draftSlugs = draftSlugsIn(dir);
    draftCount += draftSlugs.length;

    for (const slug of draftSlugs) {
      if (!showDrafts) {
        const pagePath = `${dist}${segment}/${slug}/index.html`;
        if (existsSync(pagePath)) {
          failures.push(`${slug}: page rendered at dist/${segment}/${slug}/index.html`);
        }
      }

      const reference = referenceRe(segment, slug);
      for (const file of FEED_FILES) {
        const filePath = dist + file;
        if (!existsSync(filePath)) continue;
        if (reference.test(readFileSync(filePath, 'utf-8'))) {
          failures.push(`${slug}: referenced in dist/${file}`);
        }
      }
    }
  }

  return { failures, draftCount };
}

export function main() {
  const showDrafts = process.env.SHOW_DRAFTS === 'true';

  if (showDrafts) {
    console.warn(
      '\n⚠️  assert-no-drafts: SHOW_DRAFTS=true — this build renders draft pages and is NOT a production artifact. Do not deploy dist/ from this build.\n'
    );
  }

  const { failures, draftCount } = findLeaks({ showDrafts });

  if (draftCount === 0) {
    console.log('assert-no-drafts: no draft entries in writing or changelog — nothing to check.');
    return 0;
  }

  if (failures.length > 0) {
    console.error('assert-no-drafts: draft entry/entries leaked into the build:\n');
    for (const failure of failures) console.error(`  - ${failure}`);
    console.error('\nA draft must never reach RSS, the sitemap, or llms.txt — in any environment.');
    return 1;
  }

  console.log(
    showDrafts
      ? `assert-no-drafts: ${draftCount} draft entry/entries correctly absent from RSS/sitemap/llms.txt (page render skipped — SHOW_DRAFTS=true).`
      : `assert-no-drafts: ${draftCount} draft entry/entries correctly absent from dist/.`
  );
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
