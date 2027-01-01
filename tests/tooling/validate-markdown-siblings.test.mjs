import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PRODUCTION_ORIGIN } from '../../src/data/site-origin.mjs';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const SCRIPT = 'scripts/validate-markdown-siblings.mjs';
const COPIED = [SCRIPT, 'scripts/lib/output-roots.mjs', 'src/lib/markdown-negotiation.mjs', 'src/lib/markdown-images.mjs', 'src/data/site-origin.mjs'];
const CURATED_ROUTES = [
  'src/pages/writing/[slug].md.ts',
  'src/pages/changelog/[slug].md.ts',
  'src/pages/activity.md.ts',
  'src/pages/audit.md.ts',
];
const OUTPUTS = ['dist/client', '.vercel/output/static'];
const TWIN = '---\ntitle: A page\n---\n\n# A page\n';

/** @param {string} sibling */
const page = (sibling) =>
  `<html><head><link rel="alternate" type="text/markdown" href="${PRODUCTION_ORIGIN}${sibling}"></head><body></body></html>`;

/**
 * @param {Record<string, string | null>} changes
 */
function run(changes = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'md-siblings-'));
  /** @type {Record<string, string>} */
  const files = {
    'dist/client/index.html': page('/index.md'),
    'dist/client/404.html': '<html><head></head><body></body></html>',
    'dist/client/writing/a-post/index.html': page('/writing/a-post.md'),
    'dist/client/sitemap-0.xml': '<loc>https://example.com/</loc>',
    'dist/client/rss.xml': '<link>https://example.com/</link>',
  };
  for (const route of CURATED_ROUTES) files[route] = '';
  for (const output of OUTPUTS) {
    files[`${output}/index.md`] = TWIN;
    files[`${output}/404.md`] = TWIN;
    files[`${output}/llms-full.txt`] = '![a chart](/_astro/chart.png)\n';
    files[`${output}/_astro/chart.png`] = 'png';
  }
  try {
    for (const [path, text] of Object.entries({ ...files, ...changes })) {
      if (text === null) continue;
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    for (const path of COPIED) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      copyFileSync(join(repo, path), join(dir, path));
    }
    return spawnSync(process.execPath, [join(dir, SCRIPT)], {
      encoding: 'utf8',
      env: { ...process.env, VERCEL_ENV: '' },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * @param {Record<string, string | null>} changes
 * @param {RegExp} message
 */
function assertFails(changes, message) {
  const result = run(changes);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, message);
}

test('a complete build passes', () => {
  const result = run();
  assert.equal(result.status, 0, result.stderr);
});

test('the site build runs the validator, so a gap fails the build', () => {
  const { scripts } = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
  assert.ok(scripts.build.includes(`&& node ${SCRIPT}`));
});

test('each curated markdown route must exist as a source file', () => {
  for (const route of CURATED_ROUTES) assertFails({ [route]: null }, /curated markdown route is missing/);
});

test('a build with no HTML page fails and says so', () => {
  assertFails(
    { 'dist/client/index.html': null, 'dist/client/404.html': null, 'dist/client/writing/a-post/index.html': null },
    /no built HTML pages found/,
  );
});

test('a page whose head does not name its sibling fails', () => {
  assertFails({ 'dist/client/index.html': '<html><head></head></html>' }, /has no <link rel="alternate"/);
});

test('every output root needs each converted sibling, with frontmatter and a heading', () => {
  for (const output of OUTPUTS) {
    assertFails({ [`${output}/index.md`]: null }, /has no markdown sibling at \/index\.md/);
    assertFails({ [`${output}/index.md`]: ' \n' }, /is empty/);
    assertFails({ [`${output}/index.md`]: '---\ntitle: A page\n---\n' }, /no frontmatter and heading/);
    assertFails({ [`${output}/index.md`]: '# A page\n' }, /no frontmatter and heading/);
  }
});

test('the sitemap and the feed must not list a markdown sibling', () => {
  assertFails({ 'dist/client/sitemap-0.xml': '<loc>https://example.com/about.md</loc>' }, /sitemap-0\.xml lists/);
  assertFails({ 'dist/client/rss.xml': '<link>https://example.com/about.md</link>' }, /rss\.xml lists/);
});

test('llms-full.txt must name only images an agent can fetch', () => {
  for (const output of OUTPUTS) {
    const path = `${output}/llms-full.txt`;
    assertFails({ [path]: '![a](../../assets/chart.png)\n' }, /source-tree path/);
    assertFails({ [path]: '![a](/src/assets/chart.png)\n' }, /source-tree path/);
    assertFails({ [path]: '![a](/_astro/gone.png)\n' }, /not in the build output/);
    assertFails({ [path]: `![a](${PRODUCTION_ORIGIN}/_astro/gone.png)\n` }, /not in the build output/);
  }
});
