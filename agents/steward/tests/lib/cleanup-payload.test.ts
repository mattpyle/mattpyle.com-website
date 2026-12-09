import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

import { cleanupPublishedTwin, type CleanupResult } from '../../src/lib/cleanup.js';

const exec = promisify(execFile);

const POST = 'src/content/writing/temp-post.md';
const SLUG = 'temp-post';
const HERO = 'src/assets/writing/temp-post/hero.png';
const VIDEO = 'public/video/demo.mp4';
const DICTIONARY = 'cspell.shared.yaml';
const DRAFT = [
  '---',
  'title: "A draft"',
  'draft: true',
  'hero: ../../assets/writing/temp-post/hero.png',
  '---',
  '',
  '<Video src="/video/demo.mp4" />',
  '',
].join('\n');
const PUBLISHED = DRAFT.replace('draft: true', 'draft: false');

const HERO_BYTES = 'hero-bytes\n';
const VIDEO_BYTES = 'video-bytes\n';
const DICT_BEFORE = 'words:\n  - astro\n';
const DICT_AFTER = 'words:\n  - astro\n  - webmcp\n';
let base: string;
let origin: string;
let repo: string;
let reviewedSha: string;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec('git', args, { cwd });
  return stdout.trim();
}

async function write(root: string, rel: string, body: string) {
  const abs = path.join(root, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, body, 'utf8');
}

async function makeFixture(): Promise<void> {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-cleanup-payload-'));
  origin = path.join(base, 'origin.git');
  repo = path.join(base, 'repo');

  const seed = path.join(base, 'seed');
  await fs.mkdir(seed, { recursive: true });
  await git(seed, 'init', '-b', 'master');
  await git(seed, 'config', 'user.email', 'test@example.com');
  await git(seed, 'config', 'user.name', 'Test');
  await write(seed, 'README.md', 'seed\n');
  await write(seed, DICTIONARY, DICT_BEFORE);
  await git(seed, 'add', '.');
  await git(seed, 'commit', '-m', 'initial');
  await git(base, 'clone', '--bare', seed, origin);

  await git(base, 'clone', origin, repo);
  await git(repo, 'config', 'user.email', 'test@example.com');
  await git(repo, 'config', 'user.name', 'Test');

  await git(seed, 'remote', 'add', 'origin', origin);
  await write(seed, POST, PUBLISHED);
  await write(seed, HERO, HERO_BYTES);
  await write(seed, VIDEO, VIDEO_BYTES);
  await write(seed, DICTIONARY, DICT_AFTER);
  await git(seed, 'add', '.');
  await git(seed, 'commit', '-m', 'chore(steward): publish temp-post');
  await git(seed, 'push', 'origin', 'master');

  await write(repo, POST, DRAFT);
  await write(repo, HERO, HERO_BYTES);
  await write(repo, VIDEO, VIDEO_BYTES);
  await write(repo, DICTIONARY, DICT_AFTER);
  reviewedSha = createHash('sha256').update(Buffer.from(DRAFT, 'utf8')).digest('hex');
}

function run() {
  return cleanupPublishedTwin({ repoDir: repo, relPath: POST, slug: SLUG, reviewedSha256: reviewedSha });
}

async function read(rel: string): Promise<string> {
  return (await fs.readFile(path.join(repo, rel), 'utf8')).replace(/\r\n/g, '\n');
}

function refusal(result: CleanupResult) {
  assert.equal(result.ok, false, 'expected a refusal');
  assert.ok(!result.ok);
  return result.refusal;
}

beforeEach(makeFixture);

after(async () => {
  await fs.rm(base, { recursive: true, force: true }).catch(() => {});
});

test('removes every untracked twin the publish carried, then fast-forwards', async () => {
  const result = await run();

  assert.ok(result.ok, `expected success, got: ${JSON.stringify(result)}`);
  assert.equal(result.deleted, true);
  assert.deepEqual(result.companionsDeleted.sort(), [HERO, VIDEO].sort());
  assert.deepEqual(result.companionsRestored, [DICTIONARY]);
  assert.equal(result.pulled, true);

  assert.equal(await read(POST), PUBLISHED);
  assert.equal(await read(HERO), HERO_BYTES);
  assert.equal(await read(DICTIONARY), DICT_AFTER);
  assert.equal(await git(repo, 'status', '--porcelain'), '', 'checkout should be clean');
});

test('without the companion sweep the fast-forward would have refused', async () => {
  await assert.rejects(
    () => exec('git', ['pull', '--ff-only', 'origin', 'master'], { cwd: repo }),
    /would be overwritten|local changes/i,
  );
});

test('refuses when a companion on disk differs from the published copy', async () => {
  await write(repo, HERO, 'edited-after-the-publish\n');

  const r = refusal(await run());
  assert.equal(r.guard, 'lossless');
  assert.match(r.why, /hero\.png/);
  assert.equal(await read(POST), DRAFT);
  assert.equal(await fs.readFile(path.join(repo, HERO), 'utf8'), 'edited-after-the-publish\n');
});

test('a companion origin does not carry is left where it is', async () => {
  const extra = 'public/video/unpublished.mp4';
  await write(repo, extra, 'unpublished\n');
  await write(repo, POST, DRAFT.replace('<Video src="/video/demo.mp4" />', '<Video src="/video/demo.mp4" poster="/video/unpublished.mp4" />'));
  const result = await cleanupPublishedTwin({
    repoDir: repo,
    relPath: POST,
    slug: SLUG,
    reviewedSha256: createHash('sha256')
      .update(await fs.readFile(path.join(repo, POST)))
      .digest('hex'),
  });

  assert.ok(result.ok, `expected success, got: ${JSON.stringify(result)}`);
  assert.ok(!result.companionsDeleted.includes(extra), 'a file origin never took must survive');
  assert.equal(await fs.readFile(path.join(repo, extra), 'utf8'), 'unpublished\n');
});
