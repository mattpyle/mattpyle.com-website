import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const fixtures = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
process.env.STEWARD_SITE_DIR = fixtures;

const { tellCitations } = await import('../../src/activities/tells.js');
const { TELL_CATEGORIES } = await import('../../src/lib/tells.js');

test('citations are informational, never findings that move the verdict', async () => {
  const result = await tellCitations('posts/known-good.md');

  assert.equal(result.pass, 'tell_citations');
  assert.equal(result.verdict, 'pass');
  for (const f of result.findings) assert.equal(f.severity, 'pass');
});

test('the em dash in the fixture is cited by line', async () => {
  const result = await tellCitations('posts/known-good.md');

  const emDash = result.findings.filter((f) => f.message.startsWith('EM_DASH_DENSITY'));
  assert.equal(emDash.length, 1);
  assert.equal(emDash[0].line, 13);
  assert.match(emDash[0].excerpt!, /the fixture needs updating/);
  assert.equal(emDash[0].file, 'posts/known-good.md');
});

test('no patch is ever proposed — citations inform, the author decides', async () => {
  const result = await tellCitations('posts/known-good.md');
  assert.deepEqual(result.patches, []);
});

test('metrics carry every category at zero, plus the word count the densities divide by', async () => {
  const result = await tellCitations('posts/known-good.md');
  const counts = result.metrics?.tellCounts as Record<string, number>;

  assert.equal(counts.EM_DASH_DENSITY, 1);
  assert.equal(Object.keys(counts).length, TELL_CATEGORIES.length);
  for (const c of TELL_CATEGORIES) assert.equal(typeof counts[c], 'number');

  assert.ok((result.metrics?.words as number) > 0);
});

test('no composite score is computed anywhere in this pass', async () => {
  const result = await tellCitations('posts/known-good.md');
  assert.equal(result.metrics?.aiLikenessScore, undefined);
});
