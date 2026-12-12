import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildPagePaths,
  pageCount,
  staticPagePaths,
} from '../scripts/generate-page-paths.mjs';
import { PAGE_PATHS } from '../src/data/page-paths.mjs';
import { CHANGELOG_PAGE_SIZE } from '../src/lib/changelog-order.ts';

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
  const size = CHANGELOG_PAGE_SIZE;
  assert.equal(pageCount(size), 1);
  assert.equal(pageCount(size + 1), 2);
  assert.equal(pageCount(0), 1, 'an empty changelog is still one page');
});

test('no draft slug is published in the list', () => {
  const content = mkdtempSync(join(tmpdir(), 'page-paths-'));
  try {
    for (const collection of ['writing', 'changelog']) {
      mkdirSync(join(content, collection));
      for (const [slug, draft] of [['planted-entry', false], ['planted-draft', true]]) {
        writeFileSync(join(content, collection, `${slug}.md`), `---\ntitle: ${slug}\ndraft: ${draft}\n---\n`);
      }
    }
    const paths = buildPagePaths(content);
    for (const collection of ['writing', 'changelog']) {
      assert.ok(paths.includes(`/${collection}/planted-entry`), `/${collection}/planted-entry`);
      assert.equal(paths.includes(`/${collection}/planted-draft`), false, `/${collection}/planted-draft`);
    }
  } finally {
    rmSync(content, { recursive: true, force: true });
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
