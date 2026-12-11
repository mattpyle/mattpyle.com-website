import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  acquireLock,
  baselinePaths,
  buildFolder,
  pruneBuilds,
  readCurrent,
  realSteps,
  releaseLease,
  remoteMaster,
  updateBaseline,
} from '../../scripts/lib/baseline.mjs';
import { liveness, startServer } from '../../scripts/lib/preview-servers.mjs';

const LIBRARY = pathToFileURL(join(import.meta.dirname, '../../scripts/lib/baseline.mjs')).href;
const SNAPSHOT_FILES = 40;

function stubSteps(counts = { prepare: 0, install: 0, build: 0 }, lockHash = 'lock-1') {
  return {
    counts,
    steps: {
      prepare: () => {
        counts.prepare += 1;
      },
      lockHash: () => lockHash,
      installed: () => true,
      install: () => {
        counts.install += 1;
      },
      build: () => {
        counts.build += 1;
      },
      snapshot: (/** @type {string} */ _checkout, /** @type {string} */ into) => {
        mkdirSync(join(into, 'dist', 'client'), { recursive: true });
        writeFileSync(join(into, 'dist', 'client', 'index.html'), `<!doctype html><title>${into}</title>`);
      },
    },
  };
}

const WORKER = `
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { updateBaseline } from ${JSON.stringify(LIBRARY)};
const [dir, commit, counter, files] = process.argv.slice(1);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
await updateBaseline({
  dir,
  commit,
  lockOptions: { pollMs: 50 },
  steps: {
    prepare: () => {},
    lockHash: () => 'lock-1',
    installed: () => true,
    install: () => {},
    build: async () => {
      appendFileSync(counter, process.pid + '\\n');
      await pause(1500);
    },
    snapshot: async (checkout, into) => {
      mkdirSync(join(into, 'dist', 'client'), { recursive: true });
      for (let i = 0; i < Number(files); i++) {
        writeFileSync(join(into, 'dist', 'client', 'file-' + i + '.txt'), String(i));
        await pause(5);
      }
    },
  },
});
`;

function runWorker(dir, commit, counter) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', WORKER, dir, commit, counter, String(SNAPSHOT_FILES)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  return once(child, 'exit').then(([code]) => ({ code, output }));
}

test('two updates at once build once and leave one whole baseline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'baseline-race-'));
  const counter = `${dir}-counter.txt`;
  try {
    const results = await Promise.all([runWorker(dir, 'c0ffee', counter), runWorker(dir, 'c0ffee', counter)]);
    for (const { code, output } of results) assert.equal(code, 0, output);

    const builders = readFileSync(counter, 'utf8').trim().split('\n');
    assert.equal(builders.length, 1, `built ${builders.length} times`);
    assert.equal(readCurrent(dir)?.commit, 'c0ffee');
    assert.deepEqual(readdirSync(baselinePaths(dir).builds), ['c0ffee']);
    assert.equal(readdirSync(join(buildFolder(dir, 'c0ffee'), 'dist', 'client')).length, SNAPSHOT_FILES);
    assert.equal(existsSync(baselinePaths(dir).lock), false, 'the lock is left behind');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(counter, { force: true });
  }
});

test('a second update with nothing new rebuilds and reinstalls nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'baseline-again-'));
  try {
    const { counts, steps } = stubSteps();
    const first = await updateBaseline({ dir, commit: 'aaa', steps });
    assert.equal(first.built, true);
    assert.deepEqual(counts, { prepare: 1, install: 1, build: 1 });

    const second = await updateBaseline({ dir, commit: 'aaa', steps });
    assert.equal(second.built, false);
    assert.deepEqual(counts, { prepare: 1, install: 1, build: 1 });

    await updateBaseline({ dir, commit: 'bbb', steps });
    assert.deepEqual(counts, { prepare: 2, install: 1, build: 2 }, 'the same lockfile needs no reinstall');

    await updateBaseline({ dir, commit: 'ccc', steps: stubSteps(counts, 'lock-2').steps });
    assert.deepEqual(counts, { prepare: 3, install: 2, build: 3 }, 'a changed lockfile reinstalls');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an update leaves a build that a server from another checkout still serves, and prunes it once that server stops', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'baseline-serve-'));
  const otherCheckout = mkdtempSync(join(tmpdir(), 'baseline-other-checkout-'));
  let server;
  try {
    const { steps } = stubSteps();
    releaseLease((await updateBaseline({ dir, commit: 'old', steps })).lease);
    const oldFolder = buildFolder(dir, 'old');
    const oldIndex = readFileSync(join(oldFolder, 'dist', 'client', 'index.html'), 'utf8');

    server = await startServer({
      root: join(oldFolder, 'dist', 'client'),
      cwd: oldFolder,
      registries: [join(otherCheckout, 'git', 'preview-servers'), baselinePaths(dir).servers],
    });

    releaseLease((await updateBaseline({ dir, commit: 'new', steps })).lease);
    assert.equal(readCurrent(dir)?.commit, 'new');
    assert.equal(readFileSync(join(oldFolder, 'dist', 'client', 'index.html'), 'utf8'), oldIndex, 'the served build changed');
    assert.equal(await (await fetch(`${server.origin}/`)).text(), oldIndex);

    const exited = once(server.child, 'exit');
    server.child.kill();
    await exited;
    assert.deepEqual(pruneBuilds(dir, 'new'), ['old']);
    assert.deepEqual(readdirSync(baselinePaths(dir).builds), ['new']);
  } finally {
    if (server && server.child.exitCode === null) server.child.kill();
    rmSync(dir, { recursive: true, force: true });
    rmSync(otherCheckout, { recursive: true, force: true });
  }
});

const SERVE_BASELINE = pathToFileURL(join(import.meta.dirname, '../../scripts/baseline.mjs')).href;

function siteBuild(dir, commit) {
  const folder = buildFolder(dir, commit);
  mkdirSync(join(folder, 'dist', 'client'), { recursive: true });
  writeFileSync(join(folder, 'dist', 'client', 'index.html'), '<!doctype html><title>baseline</title>');
  return folder;
}

async function deadPid() {
  const child = spawn(process.execPath, ['-e', '']);
  await once(child, 'exit');
  return /** @type {number} */ (child.pid);
}

function sleeper() {
  return spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill();
  await exited;
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function repositoryWithCommit(folder) {
  mkdirSync(folder, { recursive: true });
  git(folder, 'init', '--quiet', '--initial-branch=master');
  git(folder, 'config', 'user.email', 'test@example.invalid');
  git(folder, 'config', 'user.name', 'test');
  git(folder, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(folder, 'file.txt'), 'one\n');
  git(folder, 'add', 'file.txt');
  git(folder, 'commit', '--quiet', '-m', 'one');
  return git(folder, 'rev-parse', 'HEAD');
}

test('a command that serves the baseline attached exits on its own and leaves no server', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'baseline-attached-'));
  try {
    const folder = siteBuild(dir, 'c1');
    const script = `
      import { serveBaseline } from ${JSON.stringify(SERVE_BASELINE)};
      const [dir, folder, registry] = process.argv.slice(1);
      const served = await serveBaseline({ dir, folder, registry, detached: false });
      console.log(served.pid);
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, dir, folder, join(dir, 'registry')], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    const timer = setTimeout(() => child.kill(), 20_000);
    const [code] = await once(child, 'exit');
    clearTimeout(timer);
    assert.equal(code, 0, `the command did not exit on its own: ${output}`);
    const pid = Number(output.trim().split('\n').pop());
    assert.ok(Number.isInteger(pid), output);
    await new Promise((r) => setTimeout(r, 500));
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    if (alive) process.kill(pid);
    assert.equal(alive, false, `the baseline server ${pid} outlived the command`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a lock whose owner pid now belongs to a newer process is stale and taken over', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'baseline-reused-'));
  const reused = sleeper();
  try {
    await new Promise((r) => setTimeout(r, 300));
    writeFileSync(
      baselinePaths(dir).lock,
      JSON.stringify({ pid: reused.pid, since: new Date(Date.now() - 3_600_000).toISOString() }),
    );
    const release = await acquireLock(dir, { waitMs: 3_000, pollMs: 50 });
    assert.equal(JSON.parse(readFileSync(baselinePaths(dir).lock, 'utf8')).pid, process.pid);
    release();
    assert.equal(existsSync(baselinePaths(dir).lock), false);
  } finally {
    await stopChild(reused);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a lock whose owner died while its npm ci or build child still runs is not taken over', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'baseline-child-'));
  const build = sleeper();
  try {
    await new Promise((r) => setTimeout(r, 300));
    writeFileSync(
      baselinePaths(dir).lock,
      JSON.stringify({
        pid: await deadPid(),
        since: new Date().toISOString(),
        child: { pid: build.pid, since: new Date(Date.now() + 1_000).toISOString() },
      }),
    );
    await assert.rejects(acquireLock(dir, { waitMs: 1_500, pollMs: 50 }), /still holds/);
  } finally {
    await stopChild(build);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('two waiters on one dead lock never both hold it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'baseline-takeover-'));
  try {
    writeFileSync(baselinePaths(dir).lock, JSON.stringify({ pid: await deadPid(), since: new Date().toISOString() }));
    let resume = () => {};
    let paused = false;
    const second = acquireLock(dir, {
      waitMs: 2_000,
      pollMs: 50,
      onStale: () =>
        new Promise((r) => {
          paused = true;
          resume = () => r(undefined);
        }),
    });
    while (!paused) await new Promise((r) => setTimeout(r, 10));
    const releaseFirst = await acquireLock(dir, { waitMs: 2_000, pollMs: 50 });
    resume();
    await assert.rejects(second, /still holds/, 'the second waiter took a lock the first holds');
    releaseFirst();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a deleted baseline checkout is rebuilt: prepare adds the still-registered worktree again', async () => {
  const root = mkdtempSync(join(tmpdir(), 'baseline-readd-'));
  try {
    const repository = join(root, 'repo');
    const commit = repositoryWithCommit(repository);
    const checkout = join(root, 'baseline', 'checkout').replaceAll('\\', '/');
    const { prepare } = realSteps({ cwd: repository, npmExecPath: '' });
    await prepare(checkout, commit);
    assert.equal(existsSync(join(checkout, 'file.txt')), true);

    rmSync(checkout, { recursive: true, force: true });
    await prepare(checkout, commit);
    assert.equal(readFileSync(join(checkout, 'file.txt'), 'utf8'), 'one\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('reading origin master writes no shared ref, so runs at once cannot collide on it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'baseline-remote-'));
  try {
    const source = join(root, 'source');
    repositoryWithCommit(source);
    const origin = join(root, 'origin.git');
    git(root, 'clone', '--quiet', '--bare', source, origin);
    const worktree = join(root, 'worktree');
    git(root, 'clone', '--quiet', origin, worktree);
    const before = git(worktree, 'rev-parse', 'refs/remotes/origin/master');

    writeFileSync(join(source, 'file.txt'), 'two\n');
    git(source, 'commit', '--quiet', '-am', 'two');
    git(source, 'push', '--quiet', origin, 'master');
    const latest = git(source, 'rev-parse', 'HEAD');

    const seen = await Promise.all(Array.from({ length: 6 }, () => remoteMaster(worktree)));
    assert.deepEqual(new Set(seen), new Set([latest]));
    assert.equal(git(worktree, 'rev-parse', 'refs/remotes/origin/master'), before, 'origin/master was rewritten');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a build handed to a caller is not pruned before its server is recorded', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'baseline-lease-'));
  try {
    const { steps } = stubSteps();
    releaseLease((await updateBaseline({ dir, commit: 'old', steps })).lease);
    const handed = await updateBaseline({ dir, commit: 'old', steps });
    assert.equal(handed.built, false);

    releaseLease((await updateBaseline({ dir, commit: 'new', steps })).lease);
    assert.equal(existsSync(buildFolder(dir, 'old')), true, 'a leased build was pruned');

    releaseLease(handed.lease);
    assert.deepEqual(pruneBuilds(dir, 'new'), ['old']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a waiter runs the full liveness check once per interval, and still sees a dead holder at once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'baseline-poll-'));
  const holder = sleeper();
  try {
    await new Promise((r) => setTimeout(r, 300));
    writeFileSync(baselinePaths(dir).lock, JSON.stringify({ pid: holder.pid, since: new Date(Date.now() + 1_000).toISOString() }));
    let fullChecks = 0;
    const check = (/** @type {number} */ pid, /** @type {{ since: string }} */ owner) => {
      fullChecks += 1;
      return liveness(pid, owner);
    };
    const waiting = acquireLock(dir, { waitMs: 10_000, pollMs: 20, fullCheckMs: 60_000, check });
    await new Promise((r) => setTimeout(r, 1_000));
    assert.equal(fullChecks, 1, `${fullChecks} full checks in one second of polling`);

    const begun = Date.now();
    await stopChild(holder);
    const release = await waiting;
    assert.ok(Date.now() - begun < 3_000, `the dead holder was seen after ${Date.now() - begun} ms`);
    release();
  } finally {
    await stopChild(holder);
    rmSync(dir, { recursive: true, force: true });
  }
});
