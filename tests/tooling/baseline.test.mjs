import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { baselinePaths, buildFolder, pruneBuilds, readCurrent, updateBaseline } from '../../scripts/lib/baseline.mjs';
import { startServer } from '../../scripts/lib/preview-servers.mjs';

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
    await updateBaseline({ dir, commit: 'old', steps });
    const oldFolder = buildFolder(dir, 'old');
    const oldIndex = readFileSync(join(oldFolder, 'dist', 'client', 'index.html'), 'utf8');

    server = await startServer({
      root: join(oldFolder, 'dist', 'client'),
      cwd: oldFolder,
      registries: [join(otherCheckout, 'git', 'preview-servers'), baselinePaths(dir).servers],
    });

    await updateBaseline({ dir, commit: 'new', steps });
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
