import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  buildPagePaths,
  pageCount,
  staticPagePaths,
} from '../scripts/generate-page-paths.mjs';
import { readCollection } from '../scripts/lib/content-frontmatter.mjs';
import { PAGE_PATHS } from '../src/data/page-paths.mjs';

test('the generated module exports exactly what the generator built', () => {
  assert.deepEqual(PAGE_PATHS, buildPagePaths());
});

test('the section roots are derived from the page files, not transcribed', () => {
  const statics = staticPagePaths();
  for (const path of ['/', '/about', '/activity', '/projects', '/scorecard', '/steward', '/webmcp', '/writing']) {
    assert.ok(statics.includes(path), path);
  }
  assert.equal(statics.some((path) => path.includes('[')), false);
});

test('the changelog pager size matches the page that does the paginating', () => {
  const source = readFileSync(
    fileURLToPath(new URL('../src/pages/changelog/[...page].astro', import.meta.url)),
    'utf8'
  );
  const declared = source.match(/const PAGE_SIZE = (\d+);/);
  assert.ok(declared, 'the pager still declares PAGE_SIZE');

  const size = Number(declared[1]);
  assert.equal(pageCount(size), 1);
  assert.equal(pageCount(size + 1), 2);
  assert.equal(pageCount(0), 1, 'an empty changelog is still one page');
});

test('no draft slug is published in the list', () => {
  for (const [collection, section] of [
    ['writing', '/writing'],
    ['changelog', '/changelog'],
  ]) {
    const entries = readCollection(fileURLToPath(new URL(`../src/content/${collection}/`, import.meta.url)));
    const published = entries.filter(({ data }) => data.draft !== true);
    assert.ok(entries.length > 0, collection);
    for (const { slug, data } of entries) {
      assert.equal(PAGE_PATHS.includes(`${section}/${slug}`), data.draft !== true, `${section}/${slug}`);
    }
    assert.ok(published.length > 0, `${collection} has at least one published entry`);
  }
});

test('the list is canonical, sorted and free of duplicates', () => {
  assert.deepEqual(PAGE_PATHS, [...PAGE_PATHS].sort());
  assert.equal(new Set(PAGE_PATHS).size, PAGE_PATHS.length);
  for (const path of PAGE_PATHS) {
    assert.ok(path.startsWith('/'), path);
    assert.equal(path === '/' || !path.endsWith('/'), true, path);
  }
});
