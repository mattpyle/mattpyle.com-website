import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  isAlive,
  judgeLiveness,
  judgeProcess,
  portOpen,
  processInfo,
  readRecords,
  SERVE_SCRIPT,
  startServer,
  writeRecord,
} from '../../scripts/lib/preview-servers.mjs';
import { listServers, runServeCommand, stopServers } from '../../scripts/preview-servers.mjs';

function siteFolder() {
  const folder = mkdtempSync(join(tmpdir(), 'preview-servers-'));
  mkdirSync(join(folder, 'dist', 'client'), { recursive: true });
  writeFileSync(join(folder, 'dist', 'client', 'index.html'), '<!doctype html><title>fixture</title>');
  return { folder, root: join(folder, 'dist', 'client'), registry: join(folder, 'registry') };
}

async function until(condition, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return condition();
}

function forceStop(pid) {
  try {
    process.kill(pid);
  } catch {
    return;
  }
}

test('stopping the started process, as the app stops a task, stops the server and frees its port', async () => {
  const site = siteFolder();
  let pid;
  try {
    const started = await startServer({ root: site.root, cwd: site.folder, registries: [site.registry] });
    pid = started.pid;
    const info = processInfo(pid);
    assert.match(info?.commandLine ?? '', /serve-built-site\.mjs/, 'the started process is the server itself');
    assert.equal(await portOpen(started.port), true);

    process.kill(pid);

    assert.equal(await until(() => !isAlive(pid)), true, `pid ${pid} is still alive`);
    assert.equal(await until(async () => !(await portOpen(started.port))), true, `port ${started.port} still answers`);
  } finally {
    if (pid) forceStop(pid);
    rmSync(site.folder, { recursive: true, force: true });
  }
});

test('the server records itself; serve:stop stops it and serve:list then reads empty', async () => {
  const site = siteFolder();
  let pid;
  try {
    const started = await startServer({ root: site.root, cwd: site.folder, registries: [site.registry] });
    pid = started.pid;
    const records = readRecords(site.registry);
    assert.deepEqual(records.map((r) => [r.pid, r.port]), [[pid, started.port]]);

    const listed = listServers(site.registry);
    assert.equal(listed.length, 1);
    assert.match(listed[0], new RegExp(`pid ${pid}, port ${started.port}.*running\\.$`));

    const stopped = await stopServers(site.registry);
    assert.deepEqual(stopped, [`pid ${pid}, port ${started.port}: stopped; the port is closed.`]);
    assert.equal(isAlive(pid), false);
    assert.deepEqual(listServers(site.registry), []);
  } finally {
    if (pid) forceStop(pid);
    rmSync(site.folder, { recursive: true, force: true });
  }
});

test('a record whose pid runs another program is dropped and that program keeps running', async () => {
  const site = siteFolder();
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    await until(() => processInfo(/** @type {number} */ (other.pid)) !== null);
    writeRecord(site.registry, {
      pid: /** @type {number} */ (other.pid),
      port: 1,
      host: '127.0.0.1',
      root: site.root,
      cwd: site.folder,
      startedAt: new Date(Date.now() + 60_000).toISOString(),
      argv: [],
    });

    assert.match(listServers(site.registry)[0], /the pid now runs another program; record dropped\.$/);
    writeRecord(site.registry, {
      pid: /** @type {number} */ (other.pid),
      port: 1,
      host: '127.0.0.1',
      root: site.root,
      cwd: site.folder,
      startedAt: new Date(Date.now() + 60_000).toISOString(),
      argv: [],
    });
    const stopped = await stopServers(site.registry);
    assert.match(stopped[0], /runs another program; record dropped, nothing stopped\.$/);
    assert.equal(isAlive(/** @type {number} */ (other.pid)), true, 'the other program was stopped');
    assert.deepEqual(readRecords(site.registry), []);
  } finally {
    const exited = once(other, 'exit');
    other.kill();
    await exited;
    rmSync(site.folder, { recursive: true, force: true });
  }
});

test('only a live serve-built-site process started before its record counts as the recorded server', () => {
  const record = { pid: 10, port: 4400, startedAt: '2026-12-11T08:00:00.000Z' };
  const created = new Date('2026-12-11T07:59:59.000Z');
  const server = 'node C:\\repo\\scripts\\serve-built-site.mjs --root x --port 4400 --host 127.0.0.1';

  assert.equal(judgeProcess(record, { commandLine: server, createdAt: created }), 'ours');
  assert.equal(judgeProcess(record, null), 'gone');
  assert.equal(judgeProcess(record, { commandLine: null, createdAt: created }), 'unreadable');
  assert.equal(judgeProcess(record, { commandLine: server, createdAt: null }), 'unreadable');
  assert.equal(judgeProcess(record, { commandLine: 'node other.mjs', createdAt: created }), 'other');
  assert.equal(judgeProcess(record, { commandLine: server.replace('4400', '4401'), createdAt: created }), 'other');
  assert.equal(
    judgeProcess(record, { commandLine: server, createdAt: new Date('2026-12-11T08:05:00.000Z') }),
    'unreadable',
    'a server created after its record is kept and left running, never dropped or stopped',
  );
});

test('a baseline server whose checkout registry is gone is still listed and stopped through --baseline', async () => {
  const site = siteFolder();
  const startingCheckout = join(site.folder, 'removed-worktree');
  const checkoutRegistry = join(startingCheckout, 'git', 'preview-servers');
  const baselineRegistry = join(site.folder, 'baseline', 'servers');
  const registries = { checkout: () => checkoutRegistry, baseline: () => baselineRegistry };
  let pid;
  try {
    const started = await startServer({
      root: site.root,
      cwd: site.folder,
      registries: [checkoutRegistry, baselineRegistry],
      startedFrom: startingCheckout,
    });
    pid = started.pid;
    rmSync(startingCheckout, { recursive: true, force: true });

    const listed = await runServeCommand(['list', '--baseline'], registries);
    assert.equal(listed.code, 0);
    assert.equal(listed.lines.length, 1);
    assert.match(listed.lines[0], new RegExp(`^pid ${pid}, port ${started.port}, .*started from .*removed-worktree: running\\.$`));

    const stopped = await runServeCommand(['stop', '--baseline'], registries);
    assert.deepEqual(stopped.lines, [`pid ${pid}, port ${started.port}: stopped; the port is closed.`]);
    assert.equal(isAlive(pid), false);
    assert.equal(await portOpen(started.port), false);
    assert.deepEqual((await runServeCommand(['list', '--baseline'], registries)).lines, [
      'No preview servers recorded in the shared baseline.',
    ]);
  } finally {
    if (pid) forceStop(pid);
    rmSync(site.folder, { recursive: true, force: true });
  }
});

test('a server that exits at once fails startServer at once, not after its timeout', async () => {
  const site = siteFolder();
  try {
    const begun = Date.now();
    await assert.rejects(
      startServer({ root: join(site.folder, 'no-build'), cwd: site.folder, registries: [site.registry] }),
      /it exited/,
    );
    assert.ok(Date.now() - begun < 10_000, `startServer took ${Date.now() - begun} ms`);
  } finally {
    rmSync(site.folder, { recursive: true, force: true });
  }
});

test('a record that cannot be written warns and the server keeps serving', async () => {
  const site = siteFolder();
  const blocked = join(site.folder, 'a-file');
  writeFileSync(blocked, 'not a folder');
  const port = await new Promise((done) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port: free } = /** @type {import('node:net').AddressInfo} */ (probe.address());
      probe.close(() => done(free));
    });
  });
  const server = spawn(process.execPath, [SERVE_SCRIPT, '--root', site.root, '--port', String(port)], {
    cwd: site.folder,
    env: { ...process.env, PREVIEW_SERVER_REGISTRY: join(blocked, 'registry') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errors = '';
  server.stderr.on('data', (chunk) => (errors += chunk));
  try {
    const lines = createInterface({ input: server.stdout });
    await new Promise((done, fail) => {
      lines.on('line', (line) => line.includes('on http://') && done(undefined));
      server.once('exit', (code) => fail(new Error(`the server exited with ${code}: ${errors}`)));
    });
    await until(() => errors.includes('cannot record this server'));
    assert.match(errors, /cannot record this server/);
    const response = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(response.status, 200);
    assert.equal(server.exitCode, null, 'the server stopped');
  } finally {
    if (server.exitCode === null) {
      const exited = once(server, 'exit');
      server.kill();
      await exited;
    }
    rmSync(site.folder, { recursive: true, force: true });
  }
});

test('a holder with recorded start ticks is judged by them, so a clock step cannot make it look reused', () => {
  const since = '2026-12-11T08:00:00.000Z';
  const stepped = new Date('2026-12-11T08:00:30.000Z');
  assert.equal(judgeLiveness({ commandLine: 'node x', createdAt: stepped, startTicks: '4242' }, { since, start: '4242' }), 'alive');
  assert.equal(judgeLiveness({ commandLine: 'node x', createdAt: stepped, startTicks: '9999' }, { since, start: '4242' }), 'reused');
  assert.equal(judgeLiveness({ commandLine: 'node x', createdAt: stepped, startTicks: null }, { since }), 'reused');
  assert.equal(judgeLiveness({ commandLine: 'node x', createdAt: new Date(since), startTicks: null }, { since }), 'alive');
  assert.equal(judgeLiveness(null, { since, start: '4242' }), 'gone');
});
