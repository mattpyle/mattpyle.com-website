import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clearStaleGitLocks, git } from '../../src/lib/git.js';
import { untilFileHolds, untilTrue } from '../helpers/until.js';

let root: string;
let repo: string;
let worktree: string;

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-git-cancel-'));
  repo = path.join(root, 'repo');
  worktree = path.join(root, 'worktree');
  await fs.mkdir(repo);
  await git(repo, ['init', '-b', 'master']);
  await git(repo, ['config', 'user.email', 'test@example.com']);
  await git(repo, ['config', 'user.name', 'Test']);
  await fs.writeFile(path.join(repo, 'a.txt'), 'a\n');
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-m', 'initial']);
  await git(repo, ['worktree', 'add', '--detach', worktree, 'master']);
});

after(async () => {
  await fs.rm(root, { recursive: true, force: true }).catch(() => {});
});

const GIT_CHILD = fileURLToPath(new URL('../fixtures/git-child.mjs', import.meta.url));
const shellPath = (file: string) => `"${file.replaceAll('\\', '/')}"`;

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

test('an aborted git stops the child in its own process tree', { timeout: 50_000 }, async () => {
  const controller = new AbortController();
  const started = Date.now();
  const alias = `alias.hang=!exec ${shellPath(process.execPath)} ${shellPath(GIT_CHILD)} ../hang-started`;
  const running = git(repo, ['-c', alias, 'hang'], { signal: controller.signal });
  let child = 0;
  try {
    try {
      child = Number(await untilFileHolds(path.join(root, 'hang-started')));
      assert.ok(isRunning(child), 'the child runs before the abort');
    } finally {
      controller.abort(new Error('attempt timed out'));
      await assert.rejects(running, /attempt timed out/);
    }
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 20_000, `git must stop well before its child ends by itself after 60 s; took ${elapsed} ms`);
    await untilTrue(() => !isRunning(child), `the end of git's child process ${child}`, 10_000);
  } finally {
    if (child > 0 && isRunning(child)) process.kill(child, 'SIGKILL');
  }
});

test('an aborted git settles even when a forked shell child outlives the kill and holds its pipes', async () => {
  const controller = new AbortController();
  const started = Date.now();
  const running = git(repo, ['-c', 'alias.slowhook=!echo up > ../slowhook-started; sleep 60; echo done', 'slowhook'], { signal: controller.signal });
  try {
    await untilFileHolds(path.join(root, 'slowhook-started'));
  } finally {
    controller.abort(new Error('attempt timed out'));
    await assert.rejects(running, /attempt timed out/);
  }
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 20_000, `the attempt must stop when git exits, not when the shell's sleep does; took ${elapsed} ms`);
});

test('a git aborted before it starts never runs', async () => {
  const controller = new AbortController();
  controller.abort(new Error('already timed out'));
  await assert.rejects(git(repo, ['status'], { signal: controller.signal }), /already timed out/);
});

test('git with a signal that never fires answers like git without one', async () => {
  const head = await git(repo, ['rev-parse', 'HEAD'], { signal: new AbortController().signal });
  assert.equal(head, await git(repo, ['rev-parse', 'HEAD']));
});

test('a stale index.lock left by a killed git is removed, and the next checkout succeeds', async () => {
  const gitDir = await git(worktree, ['rev-parse', '--absolute-git-dir']);
  await fs.writeFile(path.join(gitDir, 'index.lock'), '');
  await assert.rejects(git(worktree, ['checkout', '-B', 'steward/publish-x', 'master']), /index\.lock/);

  const removed = await clearStaleGitLocks(worktree, 'steward/publish-x');

  assert.deepEqual(removed, [path.join(gitDir, 'index.lock')]);
  await git(worktree, ['checkout', '-B', 'steward/publish-x', 'master']);
  assert.equal(await git(worktree, ['rev-parse', '--abbrev-ref', 'HEAD']), 'steward/publish-x');
});

test('a stale lock on the publish branch ref is removed', async () => {
  const commonDir = path.resolve(worktree, await git(worktree, ['rev-parse', '--git-common-dir']));
  const refLock = path.join(commonDir, 'refs', 'heads', 'steward', 'publish-y') + '.lock';
  await fs.mkdir(path.dirname(refLock), { recursive: true });
  await fs.writeFile(refLock, '');

  const removed = await clearStaleGitLocks(worktree, 'steward/publish-y');

  assert.deepEqual(removed, [refLock]);
  await git(worktree, ['checkout', '-B', 'steward/publish-y', 'master']);
});
