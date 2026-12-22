import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { withWorktreeLock, worktreeLockState } from '../../src/lib/worktree-lock.js';
import { syncWorktree } from '../../src/lib/git.js';
import { untilTrue } from '../helpers/until.js';

const exec = promisify(execFile);


const tick = () => new Promise((r) => setImmediate(r));

test('a second holder cannot enter while the first is inside', async () => {
  let inside = 0;
  let maxInside = 0;
  const enter = async () => {
    inside += 1;
    maxInside = Math.max(maxInside, inside);
    await tick();
    await tick();
    inside -= 1;
  };

  await Promise.all([
    withWorktreeLock('a', enter),
    withWorktreeLock('b', enter),
    withWorktreeLock('c', enter),
  ]);

  assert.equal(maxInside, 1, 'critical sections overlapped');
  assert.deepEqual(worktreeLockState(), { holder: undefined, waiting: [] });
});

test('waiters run in FIFO order, so a long queue cannot starve the first arrival', async () => {
  const order: string[] = [];
  const holders = ['first', 'second', 'third', 'fourth'];

  await Promise.all(
    holders.map((h) =>
      withWorktreeLock(h, async () => {
        order.push(h);
        await tick();
      }),
    ),
  );

  assert.deepEqual(order, holders);
});

test('a throwing critical section releases the lock', async () => {
  await assert.rejects(
    () =>
      withWorktreeLock('thrower', async () => {
        throw new Error('build failed');
      }),
    /build failed/,
  );

  assert.equal(worktreeLockState().holder, undefined);
  assert.equal(await withWorktreeLock('after', async () => 'ok'), 'ok');
});

test('a waiter waits as long as the holder takes, rather than giving up', async () => {
  let releaseHolder!: () => void;
  const held = withWorktreeLock('long-build', async () => {
    await new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
  });

  await tick();

  let acquired = false;
  const waiting = withWorktreeLock('patient-publish', async () => {
    acquired = true;
    return 'ran';
  });

  await new Promise((r) => setTimeout(r, 50));
  assert.equal(acquired, false, 'waiter entered while the holder was inside');
  assert.deepEqual(worktreeLockState(), { holder: 'long-build', waiting: ['patient-publish'] });

  releaseHolder();
  await held;
  assert.equal(await waiting, 'ran');
  assert.deepEqual(worktreeLockState(), { holder: undefined, waiting: [] });
});

let repo: string;
let worktree: string;
const POST = 'src/content/writing/temp-post.md';

async function git(cwd: string, ...args: string[]) {
  await exec('git', args, { cwd });
}

before(async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-lock-'));
  repo = path.join(base, 'repo');
  worktree = path.join(base, 'worktree');
  await fs.mkdir(path.join(repo, 'src', 'content', 'writing'), { recursive: true });
  await git(repo, 'init', '-b', 'main');
  await git(repo, 'config', 'user.email', 'test@example.com');
  await git(repo, 'config', 'user.name', 'Test');
  await fs.writeFile(path.join(repo, POST), '---\ntitle: "committed"\n---\n', 'utf8');
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-m', 'initial');
});

after(async () => {
  await fs.rm(path.dirname(repo), { recursive: true, force: true }).catch(() => {});
});

async function buildSection(
  marker: string,
  seen: string[],
  hold: () => Promise<unknown>,
): Promise<void> {
  await fs.writeFile(path.join(repo, POST), `---\ntitle: "${marker}"\n---\n`, 'utf8');
  await syncWorktree(repo, worktree, POST);
  await hold();
  seen.push(await fs.readFile(path.join(worktree, POST), 'utf8'));
}

const untilQueued = (holder: string) => () => untilTrue(() => worktreeLockState().waiting.includes(holder), `${holder} waiting for the lock`);
const SYNCED_BYTES = '---\ntitle: "under review"\n---\n';

async function publishSection(branch: string, waitFor?: Promise<unknown>): Promise<void> {
  if (waitFor) await waitFor;
  await git(worktree, 'checkout', '-B', branch, 'main');
  await git(worktree, 'clean', '-fd');
  await fs.writeFile(path.join(worktree, POST), `---\ntitle: "${branch}"\ndraft: false\n---\n`, 'utf8');
  await git(worktree, 'add', '--', POST);
  await git(worktree, 'commit', '-m', `publish ${branch}`);
  await git(worktree, 'checkout', '--detach');
}

test('an overlapping build and publish serialise, and the build reads its own bytes', async () => {
  await syncWorktree(repo, worktree, POST);

  const seen: string[] = [];
  await Promise.all([
    withWorktreeLock('build', () => buildSection('under review', seen, untilQueued('publish'))),
    withWorktreeLock('publish', () => publishSection('steward/publish-temp-post')),
  ]);

  assert.equal(seen.length, 1);
  assert.equal(seen[0], SYNCED_BYTES);
  assert.equal(worktreeLockState().holder, undefined);
});

test('a publish that arrives mid-build waits the build out and still publishes', async () => {
  await syncWorktree(repo, worktree, POST);

  const seen: string[] = [];
  const order: string[] = [];
  const build = withWorktreeLock('buildAndAuditDraft:temp-post', () =>
    buildSection('under review', seen, untilQueued('publishPost:temp-post')).then(() => order.push('build done')),
  );

  while (worktreeLockState().holder === undefined) await tick();
  assert.equal(worktreeLockState().holder, 'buildAndAuditDraft:temp-post');

  const branch = 'steward/publish-mid-build';
  const publish = withWorktreeLock(`publishPost:temp-post`, () => {
    order.push('publish started');
    return publishSection(branch);
  });

  await tick();
  assert.deepEqual(worktreeLockState().waiting, ['publishPost:temp-post']);

  await assert.doesNotReject(() => publish);
  await build;

  assert.deepEqual(order, ['build done', 'publish started'], 'the publish waited the build out');
  assert.deepEqual(seen, [SYNCED_BYTES]);
  const { stdout } = await exec('git', ['log', '-1', '--format=%s', branch], { cwd: worktree });
  assert.equal(stdout.trim(), `publish ${branch}`);
  assert.equal(worktreeLockState().holder, undefined);
});

test('without the lock the same two sections corrupt each other (the control)', async () => {
  await syncWorktree(repo, worktree, POST);

  let buildSynced!: () => void;
  const synced = new Promise<void>((resolve) => {
    buildSynced = resolve;
  });
  let publishFinished!: () => void;
  const published = new Promise<void>((resolve) => {
    publishFinished = resolve;
  });

  const seen: string[] = [];
  let threw = false;
  try {
    await Promise.all([
      buildSection('under review', seen, () => {
        buildSynced();
        return published;
      }),
      publishSection('steward/publish-unlocked', synced).finally(publishFinished),
    ]);
  } catch {
    threw = true;
  }

  if (threw) return;

  assert.equal(seen.length, 1);
  assert.notEqual(
    seen[0],
    SYNCED_BYTES,
    'unlocked sections did not interfere — this test no longer proves anything',
  );
  assert.match(seen[0], /draft: false/);
});
