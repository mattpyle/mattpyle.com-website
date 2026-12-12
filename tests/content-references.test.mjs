import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { findBrokenContentReferences } from '../scripts/lib/content-references.mjs';

function fixture(entries, assets = ['tech-stack.png']) {
  const root = mkdtempSync(join(tmpdir(), 'content-refs-'));
  const contentRoot = join(root, 'src', 'content', 'changelog');
  mkdirSync(contentRoot, { recursive: true });
  mkdirSync(join(root, 'src', 'assets'), { recursive: true });

  for (const asset of assets) writeFileSync(join(root, 'src', 'assets', asset), '');
  for (const [name, body] of Object.entries(entries)) writeFileSync(join(contentRoot, name), body);

  return { root, contentRoot, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const entry = (hero) => `---\ntitle: "A change"\ndate: 2026-08-09\nhero: ${hero}\n---\n\nBody.\n`;

test('a resolvable relative path passes', () => {
  const { root, contentRoot, cleanup } = fixture({ 'ok.md': entry('../../assets/tech-stack.png') });
  try {
    assert.deepEqual(findBrokenContentReferences({ root, contentRoot }), []);
  } finally {
    cleanup();
  }
});

test('a content folder with no entry fails instead of passing', () => {
  const { root, contentRoot, cleanup } = fixture({});
  try {
    const failures = findBrokenContentReferences({ root, contentRoot });
    assert.equal(failures.length, 1);
    assert.match(failures[0], /no \.md or \.mdx file under src\/content\/changelog/);
  } finally {
    cleanup();
  }
});

test('a missing file names the entry, the field, the value and where it looked', () => {
  const { root, contentRoot, cleanup } = fixture({ 'typo.md': entry('../../assets/tech-stak.png') });
  try {
    const [failure, ...rest] = findBrokenContentReferences({ root, contentRoot });
    assert.equal(rest.length, 0);
    assert.match(failure, /src\/content\/changelog\/typo\.md:4/);
    assert.match(failure, /hero: \.\.\/\.\.\/assets\/tech-stak\.png/);
    assert.match(failure, /no such file/);
    assert.match(failure, /src\/assets\/tech-stak\.png/);
  } finally {
    cleanup();
  }
});

test('a path that differs only in case is a failure, not a pass', () => {
  const { root, contentRoot, cleanup } = fixture({ 'case.md': entry('../../assets/Tech-Stack.png') });
  try {
    const [failure, ...rest] = findBrokenContentReferences({ root, contentRoot });
    assert.equal(rest.length, 0);
    assert.match(failure, /wrong case/);
    assert.match(failure, /src\/assets\/tech-stack\.png/);
  } finally {
    cleanup();
  }
});

test('both spellings on a case-sensitive disk each resolve to their own file (skipped on a case-insensitive disk; CI runs it on Linux)', (t) => {
  const { root, contentRoot, cleanup } = fixture(
    {
      'upper.md': entry('../../assets/Tech-Stack.png'),
      'lower.md': entry('../../assets/tech-stack.png'),
    },
    ['Tech-Stack.png', 'tech-stack.png'],
  );
  try {
    if (readdirSync(join(root, 'src', 'assets')).length < 2 && !process.env.CI) {
      t.skip('this disk folds case, so it cannot hold both spellings');
      return;
    }
    assert.deepEqual(findBrokenContentReferences({ root, contentRoot }), []);
  } finally {
    cleanup();
  }
});

test('quoted values are checked, and non-relative values are left alone', () => {
  const { root, contentRoot, cleanup } = fixture({
    'quoted.md': entry('"../../assets/tech-stak.png"'),
    'absolute.md': `---\ntitle: "Other shapes"\nimage: /og/writing/whatever.png\nsite: https://example.com/x.png\nplain: not-a-path\n---\n`,
  });
  try {
    const failures = findBrokenContentReferences({ root, contentRoot });
    assert.equal(failures.length, 1);
    assert.match(failures[0], /quoted\.md/);
  } finally {
    cleanup();
  }
});

test('a path running through a file reports cleanly instead of throwing ENOTDIR', () => {
  const { root, contentRoot, cleanup } = fixture({
    'through.md': entry('../../assets/tech-stack.png/nested.png'),
  });
  try {
    const [failure, ...rest] = findBrokenContentReferences({ root, contentRoot });
    assert.equal(rest.length, 0);
    assert.match(failure, /no such file/);
  } finally {
    cleanup();
  }
});

test('the reported line survives a blank line opening the frontmatter', () => {
  const { root, contentRoot, cleanup } = fixture({
    'blank.md': `---\n\ntitle: "A change"\nhero: ../../assets/tech-stak.png\n---\n`,
  });
  try {
    assert.match(findBrokenContentReferences({ root, contentRoot })[0], /blank\.md:4/);
  } finally {
    cleanup();
  }
});

test('a hash inside a value is part of the path, not a comment', () => {
  const { root, contentRoot, cleanup } = fixture(
    { 'hash.md': entry('../../assets/plate#2.png') },
    ['plate#2.png']
  );
  try {
    assert.deepEqual(findBrokenContentReferences({ root, contentRoot }), []);
  } finally {
    cleanup();
  }
});

test('every bad reference is reported, not just the first', () => {
  const { root, contentRoot, cleanup } = fixture({
    'one.md': entry('../../assets/missing-one.png'),
    'two.md': entry('../../assets/missing-two.png'),
  });
  try {
    assert.equal(findBrokenContentReferences({ root, contentRoot }).length, 2);
  } finally {
    cleanup();
  }
});

test('the real content tree is clean', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  assert.deepEqual(
    findBrokenContentReferences({ root, contentRoot: join(root, 'src', 'content') }),
    []
  );
});

test('a path in any frontmatter field is checked, not only hero', () => {
  const body = entry('../../assets/tech-stak.png').replace('hero:', 'cover:');
  const { root, contentRoot, cleanup } = fixture({ 'cover.md': body });
  try {
    const [failure, ...rest] = findBrokenContentReferences({ root, contentRoot });
    assert.equal(rest.length, 0);
    assert.match(failure, /cover: \.\.\/\.\.\/assets\/tech-stak\.png/);
  } finally {
    cleanup();
  }
});

test('prebuild and predev both run the preflight', () => {
  const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.match(scripts.prebuild, /validate-content-references\.mjs/);
  assert.match(scripts.predev, /validate-content-references\.mjs/);
});
