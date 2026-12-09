import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasCuratedSibling, markdownSiblingFor } from '../src/lib/markdown-negotiation.mjs';
import { findImageTargets, isRelativeTarget } from '../src/lib/markdown-images.mjs';
import { SITE_ORIGIN } from '../src/data/site-origin.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const primaryRoot = join(root, 'dist', 'client');
const outputRoots = [primaryRoot, join(root, '.vercel', 'output', 'static')].filter((dir) => {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
});

const CURATED_ROUTES = [
  'src/pages/writing/[slug].md.ts',
  'src/pages/changelog/[slug].md.ts',
  'src/pages/activity.md.ts',
  'src/pages/audit.md.ts',
];
for (const route of CURATED_ROUTES) {
  assert.ok(existsSync(join(root, route)), `curated markdown route is missing: ${route}`);
}

/**
 * @param {string} dir
 * @returns {string[]}
 */
function filesUnder(dir) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...filesUnder(full));
    else found.push(full);
  }
  return found;
}

const allFiles = filesUnder(primaryRoot);
const htmlPages = allFiles.filter((file) => file.endsWith('.html'));
assert.ok(htmlPages.length > 0, 'no built HTML pages found — did astro build run?');

const ORIGIN = SITE_ORIGIN;
let linked = 0;
let coveredByRoute = 0;
let coveredByFile = 0;

for (const file of htmlPages) {
  const rel = relative(primaryRoot, file).split(sep).join('/');
  const pageUrl = `/${rel.replace(/(^|\/)index\.html$/, '$1').replace(/\.html$/, '')}`;
  const sibling = markdownSiblingFor(pageUrl);

  assert.ok(sibling, `built page ${pageUrl} maps to no markdown sibling URL`);

  if (pageUrl !== '/404') {
    const head = readFileSync(file, 'utf8').split('</head>')[0];
    assert.ok(
      head.includes(`<link rel="alternate" type="text/markdown" href="${ORIGIN}${sibling}"`),
      `${pageUrl} has no <link rel="alternate" type="text/markdown"> to ${sibling} in its head: ` +
        'pass markdownAlternate to Layout'
    );
    linked += 1;
  }

  if (hasCuratedSibling(sibling)) {
    coveredByRoute += 1;
    continue;
  }

  for (const outputRoot of outputRoots) {
    const target = join(outputRoot, ...sibling.slice(1).split('/'));
    assert.ok(
      existsSync(target),
      `${pageUrl} has no markdown sibling at ${sibling} in ${relative(root, outputRoot)}`
    );
    const body = readFileSync(target, 'utf8');
    assert.ok(body.trim().length > 0, `markdown sibling ${sibling} is empty`);
    assert.ok(
      body.split('---\n').length >= 3 && /\n#{1,6} \S/.test(body),
      `markdown sibling ${sibling} has no frontmatter and heading — extraction likely failed`
    );
  }
  coveredByFile += 1;
}

const sitemapPath = join(primaryRoot, 'sitemap-0.xml');
if (existsSync(sitemapPath)) {
  const sitemap = readFileSync(sitemapPath, 'utf8');
  assert.ok(!sitemap.includes('.md<'), 'sitemap-0.xml lists a .md sibling');
}
const rssPath = join(primaryRoot, 'rss.xml');
if (existsSync(rssPath)) {
  assert.ok(!readFileSync(rssPath, 'utf8').includes('.md<'), 'rss.xml lists a .md sibling');
}

let imagesChecked = 0;
for (const outputRoot of outputRoots) {
  const exportPath = join(outputRoot, 'llms-full.txt');
  assert.ok(existsSync(exportPath), `llms-full.txt is missing from ${relative(root, outputRoot)}`);
  for (const image of findImageTargets(readFileSync(exportPath, 'utf8'))) {
    const where = `llms-full.txt line ${image.line} in ${relative(root, outputRoot)}`;
    assert.ok(
      !isRelativeTarget(image.target) && !image.target.includes('src/assets'),
      `${where}: image "${image.target}" is a source-tree path an agent cannot fetch`
    );
    const builtPath = image.target.startsWith(`${ORIGIN}/`)
      ? image.target.slice(ORIGIN.length)
      : image.target;
    if (!builtPath.startsWith('/_astro/')) continue;
    const file = join(outputRoot, ...decodeURI(builtPath.replace(/[?#].*$/, '')).slice(1).split('/'));
    assert.ok(existsSync(file), `${where}: image ${image.target} is not in the build output`);
    imagesChecked += 1;
  }
}

console.log(
  `validate-markdown-siblings: ${imagesChecked} image address check(s) on llms-full.txt across ${outputRoots.length} output root(s), each file in the build output.`
);
console.log(
  `validate-markdown-siblings: ${htmlPages.length} built page(s) covered — ` +
    `${coveredByFile} by a converted file in ${outputRoots.length} output root(s), ${coveredByRoute} by a curated route; ` +
    `${linked} name their sibling in the head.`
);
