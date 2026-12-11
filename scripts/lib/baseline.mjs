import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

import { checkCheckout } from '../check-install.mjs';
import { isAlive, readRecords, recordStatus } from './preview-servers.mjs';

export const LOCK_WAIT_MS = 30 * 60_000;
export const LOCK_POLL_MS = 500;
export const LOCK_ORPHAN_MS = 60_000;

/**
 * @param {string} cwd
 */
export function mainCheckout(cwd) {
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  return dirname(resolve(common));
}

/**
 * @param {string} cwd
 */
export function baselineDir(cwd) {
  return `${mainCheckout(cwd)}-baseline`;
}

/**
 * @param {string} dir
 */
export function baselinePaths(dir) {
  return {
    checkout: join(dir, 'checkout'),
    builds: join(dir, 'builds'),
    current: join(dir, 'current.json'),
    lock: join(dir, 'update.lock'),
    servers: join(dir, 'servers'),
  };
}

/**
 * @param {string} dir
 * @param {string} commit
 */
export function buildFolder(dir, commit) {
  return join(baselinePaths(dir).builds, commit);
}

/**
 * @param {string} dir
 * @returns {{ commit: string, lockHash: string, builtAt: string } | null}
 */
export function readCurrent(dir) {
  try {
    const current = JSON.parse(readFileSync(baselinePaths(dir).current, 'utf8'));
    return typeof current.commit === 'string' ? current : null;
  } catch {
    return null;
  }
}

/**
 * @param {string} dir
 */
export function currentBuild(dir) {
  const current = readCurrent(dir);
  if (!current) return null;
  const folder = buildFolder(dir, current.commit);
  return existsSync(folder) ? { ...current, folder } : null;
}

/**
 * @param {string} file
 * @param {unknown} value
 */
function writeJsonAtomically(file, value) {
  const temporary = `${file}.tmp-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(temporary, file);
      return;
    } catch (error) {
      if (attempt >= 20) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

/**
 * @param {string} lock
 * @returns {{ pid: number } | null}
 */
function lockOwner(lock) {
  try {
    const owner = JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8'));
    return Number.isInteger(owner.pid) ? owner : null;
  } catch {
    return null;
  }
}

/**
 * @param {string} lock
 */
function lockIsStale(lock) {
  const owner = lockOwner(lock);
  if (owner) return !isAlive(owner.pid);
  try {
    return Date.now() - statSync(lock).mtimeMs > LOCK_ORPHAN_MS;
  } catch {
    return false;
  }
}

/**
 * @param {string} dir
 * @param {{ waitMs?: number, pollMs?: number, onWait?: (owner: { pid: number } | null) => void }} [options]
 * @returns {Promise<() => void>}
 */
export async function acquireLock(dir, { waitMs = LOCK_WAIT_MS, pollMs = LOCK_POLL_MS, onWait } = {}) {
  const { lock } = baselinePaths(dir);
  mkdirSync(dir, { recursive: true });
  const deadline = Date.now() + waitMs;
  let told = false;
  for (;;) {
    try {
      mkdirSync(lock);
      writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, since: new Date().toISOString() }));
      return () => rmSync(lock, { recursive: true, force: true });
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') throw error;
    }
    if (lockIsStale(lock)) {
      const aside = `${lock}.stale-${process.pid}-${Date.now()}`;
      try {
        renameSync(lock, aside);
        rmSync(aside, { recursive: true, force: true });
      } catch {
        continue;
      }
      continue;
    }
    if (Date.now() > deadline) throw new Error(`baseline: another update still holds ${lock}`);
    if (!told) {
      onWait?.(lockOwner(lock));
      told = true;
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/**
 * @param {string} dir
 * @returns {Set<string>}
 */
export function liveBuildRoots(dir) {
  const { servers, builds } = baselinePaths(dir);
  const roots = new Set();
  for (const record of readRecords(servers)) {
    const status = recordStatus(record);
    if (status === 'gone' || status === 'other') continue;
    const inside = relative(builds, resolve(record.root));
    if (!inside.startsWith('..') && inside !== '') roots.add(inside.split(sep)[0]);
  }
  return roots;
}

/**
 * @param {string} dir
 * @param {string} keep
 * @returns {string[]}
 */
export function pruneBuilds(dir, keep) {
  const { builds } = baselinePaths(dir);
  const inUse = liveBuildRoots(dir);
  const removed = [];
  let names;
  try {
    names = readdirSync(builds);
  } catch {
    return removed;
  }
  for (const name of names) {
    if (name === keep || inUse.has(name)) continue;
    const temporary = /\.tmp-(\d+)$/.exec(name);
    if (temporary && isAlive(Number(temporary[1]))) continue;
    rmSync(join(builds, name), { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

/**
 * @typedef {object} BaselineSteps
 * @property {(checkout: string, commit: string) => void | Promise<void>} prepare
 * @property {(checkout: string) => string} lockHash
 * @property {(checkout: string) => boolean} installed
 * @property {(checkout: string) => void | Promise<void>} install
 * @property {(checkout: string) => void | Promise<void>} build
 * @property {(checkout: string, into: string) => void | Promise<void>} snapshot
 */

/**
 * @param {{ dir: string, commit: string, steps: BaselineSteps, log?: (line: string) => void, lockOptions?: { waitMs?: number, pollMs?: number } }} options
 * @returns {Promise<{ commit: string, folder: string, built: boolean, installed: boolean }>}
 */
export async function updateBaseline({ dir, commit, steps, log = () => {}, lockOptions = {} }) {
  const existing = currentBuild(dir);
  if (existing?.commit === commit) return { commit, folder: existing.folder, built: false, installed: false };

  const release = await acquireLock(dir, {
    ...lockOptions,
    onWait: (owner) => log(`baseline: waiting for another update${owner ? ` (pid ${owner.pid})` : ''} to finish.`),
  });
  try {
    const settled = currentBuild(dir);
    if (settled?.commit === commit) return { commit, folder: settled.folder, built: false, installed: false };

    const paths = baselinePaths(dir);
    log(`baseline: moving to ${commit.slice(0, 12)}.`);
    await steps.prepare(paths.checkout, commit);
    const lockHash = steps.lockHash(paths.checkout);
    const previous = readCurrent(dir);
    let installed = false;
    if (previous?.lockHash !== lockHash || !steps.installed(paths.checkout)) {
      log('baseline: installing (npm ci).');
      await steps.install(paths.checkout);
      installed = true;
    }
    log('baseline: building without drafts.');
    await steps.build(paths.checkout);

    const folder = buildFolder(dir, commit);
    if (!existsSync(folder)) {
      mkdirSync(paths.builds, { recursive: true });
      const temporary = `${folder}.tmp-${process.pid}`;
      rmSync(temporary, { recursive: true, force: true });
      await steps.snapshot(paths.checkout, temporary);
      renameSync(temporary, folder);
    }
    writeJsonAtomically(paths.current, { commit, lockHash, builtAt: new Date().toISOString() });
    const removed = pruneBuilds(dir, commit);
    if (removed.length > 0) log(`baseline: removed ${removed.length} old build${removed.length === 1 ? '' : 's'} (${removed.join(', ')}).`);
    return { commit, folder, built: true, installed };
  } finally {
    release();
  }
}

/**
 * @param {string} cwd
 */
export function fetchMaster(cwd) {
  execFileSync('git', ['fetch', '--quiet', 'origin', 'master'], { cwd, stdio: ['ignore', 'ignore', 'inherit'] });
  return execFileSync('git', ['rev-parse', 'origin/master'], { cwd, encoding: 'utf8' }).trim();
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} [env]
 */
function runOrThrow(command, args, cwd, env = process.env) {
  const { status } = spawnSync(command, args, { cwd, env, stdio: 'inherit', windowsHide: true });
  if (status !== 0) throw new Error(`baseline: \`${basename(command)} ${args.join(' ')}\` failed in ${cwd} (exit ${status}).`);
}

/**
 * @param {{ cwd: string, npmExecPath: string }} options
 * @returns {BaselineSteps}
 */
export function realSteps({ cwd, npmExecPath }) {
  const env = { ...process.env };
  delete env.SHOW_DRAFTS;
  return {
    prepare(checkout, commit) {
      if (!existsSync(join(checkout, '.git'))) {
        runOrThrow('git', ['worktree', 'add', '--detach', checkout, commit], cwd);
      } else {
        runOrThrow('git', ['checkout', '--quiet', '--detach', '--force', commit], checkout);
      }
    },
    lockHash(checkout) {
      return createHash('sha256').update(readFileSync(join(checkout, 'package-lock.json'))).digest('hex');
    },
    installed(checkout) {
      return checkCheckout(checkout).ok;
    },
    install(checkout) {
      runOrThrow(process.execPath, [npmExecPath, 'ci', '--no-audit', '--no-fund'], checkout, env);
    },
    build(checkout) {
      runOrThrow(process.execPath, [npmExecPath, 'run', 'build'], checkout, env);
    },
    snapshot(checkout, into) {
      cpSync(join(checkout, 'dist', 'client'), join(into, 'dist', 'client'), { recursive: true, dereference: true });
      cpSync(join(checkout, '.vercel', 'output'), join(into, '.vercel', 'output'), { recursive: true, dereference: true });
    },
  };
}
