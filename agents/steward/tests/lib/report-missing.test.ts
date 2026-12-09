import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const ROOT = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-report-'));
process.env.STEWARD_SITE_DIR = ROOT;

const { describeMissingReport, readPostState } = await import('../../src/lib/read-report.js');

const WRITING = path.join(ROOT, 'src', 'content', 'writing');

before(async () => {
  await fs.mkdir(WRITING, { recursive: true });
  await fs.writeFile(
    path.join(WRITING, 'a-draft.md'),
    '---\ntitle: "A draft"\ndraft: true\n---\n\nBody.\n',
    'utf8',
  );
  await fs.writeFile(
    path.join(WRITING, 'published.md'),
    '---\ntitle: "Published"\ndraft: false\n---\n\nBody.\n',
    'utf8',
  );
  await fs.writeFile(
    path.join(WRITING, 'no-draft-key.md'),
    '---\ntitle: "No draft key"\n---\n\nBody.\n',
    'utf8',
  );
});

after(async () => {
  await fs.rm(ROOT, { recursive: true, force: true }).catch(() => {});
});

test('the three states are read off the file, not guessed', async () => {
  assert.equal(await readPostState('writing', 'a-draft'), 'draft');
  assert.equal(await readPostState('writing', 'published'), 'published');
  assert.equal(await readPostState('writing', 'no-draft-key'), 'published');
  assert.equal(await readPostState('writing', 'never-existed'), 'missing');
});

test('a published post is sent to `audit`, never to the verb that refuses it', async () => {
  const message = describeMissingReport('writing', 'published', 'published');
  assert.match(message, /steward audit writing published/);
  assert.doesNotMatch(message, /run `steward review/);
  assert.match(message, /gate mode/);
  assert.match(message, /draft: true/);
});

test('a draft is sent to `review`, with `audit` named for after it publishes', async () => {
  const message = describeMissingReport('writing', 'a-draft', 'draft');
  assert.match(message, /steward review a-draft/);
  assert.match(message, /steward audit writing a-draft/);
});

test('a slug with no post says so, rather than advising a command for a file that is not there', async () => {
  const message = describeMissingReport('changelog', 'typo-slug', 'missing');
  assert.match(message, /no post at/);
  assert.match(message, /src[\\/]content[\\/]changelog[\\/]typo-slug\.md/);
  assert.match(message, /--collection/);
});

test('every state explains that `score` archives somewhere else', async () => {
  for (const state of ['draft', 'published', 'missing'] as const) {
    const message = describeMissingReport('writing', 'a-draft', state);
    assert.match(message, /_study/, state);
    assert.match(message, /reviews\/<collection>\/<slug>\//, state);
  }
});
