import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import matter from 'gray-matter';
import { useRealSite } from '../helpers/real-site.js';

const SITE_DIR = useRealSite();

const { runCspell } = await import('../../src/activities/cspell.js');

const COLLECTIONS = ['writing', 'changelog'] as const;

async function publishedPosts(collection: string): Promise<string[]> {
  const dir = path.join(SITE_DIR, 'src', 'content', collection);
  const entries = await fs.readdir(dir);
  const published: string[] = [];
  for (const name of entries) {
    if (!name.endsWith('.md')) continue;
    const raw = await fs.readFile(path.join(dir, name), 'utf8');
    if (matter(raw).data.draft === true) continue;
    published.push(`src/content/${collection}/${name}`);
  }
  return published;
}

test('Steward still flags the smoke-test fixture the SITE spellcheck ignores', async () => {
  const result = await runCspell('src/content/writing/steward-smoke-test.md');
  assert.ok(
    result.findings.length > 0,
    'Steward must still see the deliberate typos in the smoke-test fixture',
  );
  assert.equal(result.verdict, 'block');
});

test('every published post is spelling-clean (the dictionary has not gone stale)', async () => {
  const offenders: string[] = [];
  for (const collection of COLLECTIONS) {
    const posts = await publishedPosts(collection);
    assert.ok(posts.length > 0, `found no published posts in the ${collection} collection`);
    for (const file of posts) {
      const result = await runCspell(file);
      for (const f of result.findings) {
        offenders.push(`${f.file}:${f.line} ${f.message}`);
      }
    }
  }

  assert.deepEqual(
    offenders,
    [],
    `cspell flagged published prose. Either the dictionary is stale (add the term to ` +
      `cspell.shared.yaml) or these are real typos:\n  ${offenders.join('\n  ')}`,
  );
});
