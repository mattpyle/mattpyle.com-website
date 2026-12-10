#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { assertA11yPortBindable } from './lib/a11y-port.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const LOCK_MAX_AGE_MS = 15 * 60 * 1000;

const VALUE_FLAGS = new Set([
  '-c', '-g', '-j', '--config', '--grep', '--grep-invert', '--shard', '--workers', '--project', '--reporter', '--timeout',
  '--retries', '--repeat-each', '--max-failures', '--output', '--tsconfig', '--trace', '--global-timeout', '--ui-host', '--ui-port',
]);
const SCOPE_FLAGS = new Set(['-g', '--grep', '--list', '--last-failed', '--only-changed']);

function isFile(arg) {
  const path = resolve(process.cwd(), arg.replace(/(:\d+){1,2}$/, ''));
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isScoped(args) {
  let expectValue = false;
  for (const arg of args) {
    if (expectValue) {
      expectValue = false;
      continue;
    }
    if (!arg.startsWith('-')) {
      if (isFile(arg)) return true;
      continue;
    }
    const [flag] = arg.split('=');
    if (SCOPE_FLAGS.has(flag)) return true;
    if (VALUE_FLAGS.has(flag) && !arg.includes('=')) expectValue = true;
  }
  return false;
}

function lockPath() {
  return join(tmpdir(), 'mattpyle-a11y-full-run.lock');
}

function holderOf(path) {
  try {
    const holder = JSON.parse(readFileSync(path, 'utf8'));
    if (Date.now() - holder.started > LOCK_MAX_AGE_MS) return null;
    process.kill(holder.pid, 0);
    return holder;
  } catch (error) {
    if (error.code === 'EPERM') return JSON.parse(readFileSync(path, 'utf8'));
    return null;
  }
}

function takeLock() {
  const path = lockPath();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx');
      writeSync(fd, JSON.stringify({ pid: process.pid, checkout: root, started: Date.now() }));
      closeSync(fd);
      return null;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const holder = holderOf(path);
      if (holder) return holder;
      try {
        unlinkSync(path);
      } catch {
        continue;
      }
    }
  }
  return holderOf(path) ?? { checkout: 'another checkout' };
}

function releaseLock() {
  try {
    const holder = JSON.parse(readFileSync(lockPath(), 'utf8'));
    if (holder.pid === process.pid) unlinkSync(lockPath());
  } catch {
    return;
  }
}

const argv = process.argv.slice(2);
const buildFirst = argv.includes('--build-first');
const all = argv.includes('--all');
const args = argv.filter(arg => arg !== '--build-first' && arg !== '--all');
const ci = Boolean(process.env.CI);
const scoped = isScoped(args);

if (!ci && !scoped && !all) {
  console.error(
    [
      'npm run a11y runs one spec, or the whole suite with --all.',
      'Name a spec:  npm run a11y -- tests/a11y/keyboard.spec.ts --workers=2',
      'Run it all:   npm run a11y -- --all',
    ].join('\n'),
  );
  process.exit(1);
}

const fullLocalRun = !ci && !scoped;
if (fullLocalRun) {
  const holder = takeLock();
  if (holder) {
    console.error(`A full a11y run is already going in ${holder.checkout}. Wait for it, or run one spec.`);
    process.exit(1);
  }
  process.on('exit', releaseLock);
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(130));
}

if (buildFirst) {
  const { status } = spawnSync(process.execPath, ['scripts/build-if-stale.mjs'], { cwd: root, stdio: 'inherit' });
  if (status !== 0) process.exit(status ?? 1);
}

await assertA11yPortBindable();

const cli = createRequire(import.meta.url).resolve('@playwright/test/cli');
const child = spawn(process.execPath, [cli, 'test', ...args], { cwd: root, stdio: 'inherit' });
child.on('exit', (code, signal) => {
  process.exitCode = code ?? (signal ? 1 : 0);
});
process.on('exit', () => child.kill());
