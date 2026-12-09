import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { assertValidSlug, isValidSlug, postRelPath, urlPathFor } from '../../src/config.js';

test('real slugs are accepted', () => {
  for (const slug of ['hello-world', 'accessibility-and-ai', 'astro-rebuild', 'webmcp-tools']) {
    assert.equal(isValidSlug(slug), true, slug);
  }
});

test('digits and hyphenated numerics are fine', () => {
  assert.equal(isValidSlug('post-2026-07'), true);
  assert.equal(isValidSlug('h2'), true);
});

const REJECTED = [
  '../../../steward/steward-spec',
  '../../../CLAUDE',
  '..',
  'a/b',
  'a\\b',
  '/etc/passwd',
  'hello-world.md',
  'Hello-World',
  'hello_world',
  'hello world',
  'hello--world',
  '-hello',
  'hello-',
  '',
];

for (const slug of REJECTED) {
  test(`rejects ${JSON.stringify(slug)}`, () => {
    assert.equal(isValidSlug(slug), false);
    assert.throws(() => assertValidSlug(slug), /Invalid slug/);
    assert.throws(() => postRelPath(slug), /Invalid slug/);
    assert.throws(() => urlPathFor(slug), /Invalid slug/);
  });
}

test('the traversal this closes really did escape the collection', () => {
  const unguarded = `src/content/writing/${'../../../steward/steward-spec'}.md`;
  assert.equal(path.join(unguarded), path.join('steward/steward-spec.md'));
  assert.equal(unguarded.startsWith('src/content/'), true);
  assert.equal(path.join(unguarded).startsWith('src'), false);

  assert.throws(() => postRelPath('../../../steward/steward-spec'), /Invalid slug/);
});

test('a valid slug still resolves inside its collection', () => {
  assert.equal(postRelPath('hello-world'), 'src/content/writing/hello-world.md');
  assert.equal(postRelPath('astro-rebuild', 'changelog'), 'src/content/changelog/astro-rebuild.md');
  assert.equal(urlPathFor('hello-world'), '/writing/hello-world/');
});
