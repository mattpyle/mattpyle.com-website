import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  isAlive,
  judgeProcess,
  portOpen,
  processInfo,
  readRecords,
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
    'other',
    'a process created after the record is a reused pid',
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
