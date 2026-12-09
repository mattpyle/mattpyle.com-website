import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { syncWorktree, worktreeExists, needsInstall, recordInstall } from '../../src/lib/git.js';

const exec = promisify(execFile);

let repo: string;
let worktree: string;
const POST = 'src/content/writing/temp-post.md';

async function git(cwd: string, ...args: string[]) {
  await exec('git', args, { cwd });
}

async function write(root: string, rel: string, body: string) {
  const abs = path.join(root, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, body, 'utf8');
}

before(async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-wt-'));
  repo = path.join(base, 'repo');
  worktree = path.join(base, 'worktree');
  await fs.mkdir(path.join(repo, 'src', 'content', 'writing'), { recursive: true });
  await git(repo, 'init', '-b', 'main');
  await git(repo, 'config', 'user.email', 'test@example.com');
  await git(repo, 'config', 'user.name', 'Test');
  await fs.writeFile(path.join(repo, POST), '---\ntitle: "committed"\n---\n', 'utf8');
  await fs.writeFile(path.join(repo, 'package-lock.json'), '{"v":1}', 'utf8');
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-m', 'initial');
});

after(async () => {
  await fs.rm(path.dirname(repo), { recursive: true, force: true }).catch(() => {});
});

test('creates a detached worktree on first sync', async () => {
  assert.equal(await worktreeExists(repo, worktree), false);

  const result = await syncWorktree(repo, worktree, POST);

  assert.equal(result.created, true);
  assert.equal(await worktreeExists(repo, worktree), true);
  const { stdout } = await exec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: worktree });
  assert.equal(stdout.trim(), 'HEAD');
});

test('reuses an existing worktree rather than recreating it', async () => {
  const result = await syncWorktree(repo, worktree, POST);
  assert.equal(result.created, false);
});

test('copies the UNCOMMITTED post file so the audit sees what the human has', async () => {
  const live = '---\ntitle: "uncommitted edit"\n---\n\nBody the human is still writing.\n';
  await fs.writeFile(path.join(repo, POST), live, 'utf8');

  await syncWorktree(repo, worktree, POST);

  assert.equal(await fs.readFile(path.join(worktree, POST), 'utf8'), live);
  assert.equal(await fs.readFile(path.join(repo, POST), 'utf8'), live);
});

test('copies a post file that does not exist in HEAD at all', async () => {
  const brandNew = 'src/content/writing/never-committed.md';
  await fs.writeFile(path.join(repo, brandNew), '---\ntitle: "new"\n---\n', 'utf8');

  await syncWorktree(repo, worktree, brandNew);

  assert.match(await fs.readFile(path.join(worktree, brandNew), 'utf8'), /title: "new"/);
});

test('a hard reset discards edits made inside the worktree', async () => {
  const strayPath = path.join(worktree, 'src', 'content', 'writing', 'stray.md');
  await fs.writeFile(strayPath, 'left over from a previous audit', 'utf8');

  await syncWorktree(repo, worktree, POST);

  await assert.rejects(() => fs.stat(strayPath));
});

test('overlays the whole payload, not only the markdown', async () => {
  const withAssets = 'src/content/writing/post-with-assets.md';
  await write(
    repo,
    withAssets,
    [
      '---',
      'title: "assets"',
      'draft: true',
      'hero: ../../assets/writing/post-with-assets/hero.png',
      '---',
      '',
      '![body](../../assets/writing/post-with-assets/body.png)',
      '',
      '<Video src="/video/demo.mp4" poster="/video/demo-poster.jpg" />',
      '',
    ].join('\n'),
  );
  await write(repo, 'src/assets/writing/post-with-assets/hero.png', 'hero-bytes');
  await write(repo, 'src/assets/writing/post-with-assets/body.png', 'body-bytes');
  await write(repo, 'public/video/demo.mp4', 'video-bytes');
  await write(repo, 'public/video/demo-poster.jpg', 'poster-bytes');
  await write(repo, 'cspell.shared.yaml', 'words:\n  - webmcp\n');

  const result = await syncWorktree(repo, worktree, withAssets);

  assert.deepEqual(result.copied, [
    withAssets,
    'src/assets/writing/post-with-assets/body.png',
    'src/assets/writing/post-with-assets/hero.png',
    'public/video/demo-poster.jpg',
    'public/video/demo.mp4',
    'cspell.shared.yaml',
  ]);
  for (const rel of result.copied) {
    assert.equal(
      await fs.readFile(path.join(worktree, rel), 'utf8'),
      await fs.readFile(path.join(repo, rel), 'utf8'),
      `${rel} should be byte-identical in the worktree`,
    );
  }
  assert.equal(result.payload.dictionary, 'cspell.shared.yaml');
});

test('the payload survives the reset that discards everything else', async () => {
  const heroInWorktree = path.join(worktree, 'src/assets/writing/post-with-assets/hero.png');
  await fs.rm(heroInWorktree);

  await syncWorktree(repo, worktree, 'src/content/writing/post-with-assets.md');

  assert.equal(await fs.readFile(heroInWorktree, 'utf8'), 'hero-bytes');
});

test('npm ci is required initially, then cached on an unchanged lockfile', async () => {
  const stateFile = path.join(os.tmpdir(), `steward-install-${Date.now()}.json`);

  const first = await needsInstall(worktree, stateFile);
  assert.equal(first.needed, true);

  await fs.mkdir(path.join(worktree, 'node_modules'), { recursive: true });
  await recordInstall(stateFile, first.hash);

  const second = await needsInstall(worktree, stateFile);
  assert.equal(second.needed, false, 'unchanged lockfile should not reinstall');

  await fs.writeFile(path.join(worktree, 'package-lock.json'), '{"v":2}', 'utf8');
  const third = await needsInstall(worktree, stateFile);
  assert.equal(third.needed, true);
  assert.notEqual(third.hash, second.hash);

  await fs.rm(stateFile, { force: true });
});
