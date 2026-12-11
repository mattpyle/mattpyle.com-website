import { execFile, execFileSync, spawn } from 'node:child_process';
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
import { promisify } from 'node:util';

import { checkCheckout } from '../check-install.mjs';
import { isAlive, liveness, readRecords, recordStatus, startTicksOf } from './preview-servers.mjs';

export const LOCK_WAIT_MS = 30 * 60_000;
export const LOCK_POLL_MS = 500;
export const LOCK_ORPHAN_MS = 60_000;
export const LOCK_FULL_CHECK_MS = 15_000;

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
    takeover: join(dir, 'update.lock.takeover'),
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
  renameWithRetry(temporary, file);
}

/**
 * @param {string} from
 * @param {string} to
 */
function renameWithRetry(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      if (attempt >= 20) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

const BUSY_CODES = new Set(['EEXIST', 'EPERM']);

/**
 * @param {unknown} error
 */
function isBusy(error) {
  return BUSY_CODES.has(/** @type {NodeJS.ErrnoException} */ (error).code ?? '');
}

const OWN_START = startTicksOf(process.pid);

/**
 * @param {number} pid
 * @param {string | null} start
 */
function holder(pid, start) {
  return { pid, since: new Date().toISOString(), ...(start ? { start } : {}) };
}

/**
 * @param {string} file
 * @returns {{ text: string, owner: { pid: number, since: string, start?: string, child?: { pid: number, since: string, start?: string } } | null } | null}
 */
function readLockFile(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  try {
    const owner = JSON.parse(text);
    return { text, owner: Number.isInteger(owner.pid) && typeof owner.since === 'string' ? owner : null };
  } catch {
    return { text, owner: null };
  }
}

/**
 * @param {string} file
 * @param {{ owner: { pid: number, since: string, start?: string, child?: { pid: number, since: string, start?: string } } | null }} lock
 * @param {{ full?: boolean, check?: typeof liveness }} [options]
 */
function lockIsStale(file, lock, { full = true, check = liveness } = {}) {
  if (!lock.owner) {
    try {
      return Date.now() - statSync(file).mtimeMs > LOCK_ORPHAN_MS;
    } catch {
      return false;
    }
  }
  const { child } = lock.owner;
  if (!full) return !isAlive(lock.owner.pid) && (!child || !isAlive(child.pid));
  if (check(lock.owner.pid, lock.owner) === 'alive') return false;
  return !child || check(child.pid, child) !== 'alive';
}

function ownerText() {
  return JSON.stringify(holder(process.pid, OWN_START));
}

/**
 * @param {string} dir
 * @param {string} seen
 * @param {typeof liveness} check
 */
function takeOver(dir, seen, check) {
  const { lock, takeover } = baselinePaths(dir);
  try {
    writeFileSync(takeover, ownerText(), { flag: 'wx' });
  } catch (error) {
    if (!isBusy(error)) throw error;
    const marker = readLockFile(takeover);
    if (marker && lockIsStale(takeover, marker, { check })) rmSync(takeover, { force: true });
    return null;
  }
  try {
    const now = readLockFile(lock);
    if (!now || now.text !== seen || !lockIsStale(lock, now, { check })) return null;
    const mine = ownerText();
    writeFileSync(lock, mine);
    return mine;
  } finally {
    rmSync(takeover, { force: true });
  }
}

/**
 * @param {string} dir
 * @param {string} mine
 */
function releaser(dir, mine) {
  const { lock } = baselinePaths(dir);
  return () => {
    const now = readLockFile(lock);
    const held = JSON.parse(mine);
    if (now?.owner && now.owner.pid === held.pid && now.owner.since === held.since) rmSync(lock, { force: true });
  };
}

/**
 * @param {string} dir
 * @param {{ pid: number, since: string, start?: string } | null} child
 */
export function setLockChild(dir, child) {
  const { lock } = baselinePaths(dir);
  const now = readLockFile(lock);
  if (!now?.owner || now.owner.pid !== process.pid) return;
  const owner = { pid: now.owner.pid, since: now.owner.since, ...(now.owner.start ? { start: now.owner.start } : {}) };
  writeFileSync(lock, JSON.stringify(child ? { ...owner, child } : owner));
}

/**
 * @param {string} dir
 * @param {{ waitMs?: number, pollMs?: number, fullCheckMs?: number, check?: typeof liveness, onWait?: (owner: { pid: number } | null) => void, onStale?: () => Promise<void> }} [options]
 * @returns {Promise<() => void>}
 */
export async function acquireLock(
  dir,
  { waitMs = LOCK_WAIT_MS, pollMs = LOCK_POLL_MS, fullCheckMs = LOCK_FULL_CHECK_MS, check = liveness, onWait, onStale } = {},
) {
  const { lock } = baselinePaths(dir);
  mkdirSync(dir, { recursive: true });
  const deadline = Date.now() + waitMs;
  let told = false;
  let lastFull = -Infinity;
  for (;;) {
    const mine = ownerText();
    try {
      writeFileSync(lock, mine, { flag: 'wx' });
      return releaser(dir, mine);
    } catch (error) {
      if (!isBusy(error)) throw error;
    }
    const seen = readLockFile(lock);
    const full = Date.now() - lastFull >= fullCheckMs;
    if (full) lastFull = Date.now();
    if (seen && lockIsStale(lock, seen, { full, check })) {
      await onStale?.();
      const taken = takeOver(dir, seen.text, check);
      if (taken) return releaser(dir, taken);
      continue;
    }
    if (Date.now() > deadline) throw new Error(`baseline: another update still holds ${lock}`);
    if (!told) {
      onWait?.(seen?.owner ?? null);
      told = true;
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

const heldLeases = new Set();
let leaseCount = 0;

function releaseAllLeases() {
  for (const lease of heldLeases) rmSync(lease, { force: true });
  heldLeases.clear();
}

/**
 * @param {string} dir
 * @param {string} commit
 */
export function takeLease(dir, commit) {
  const { servers } = baselinePaths(dir);
  mkdirSync(servers, { recursive: true });
  if (heldLeases.size === 0) process.once('exit', releaseAllLeases);
  leaseCount += 1;
  const lease = join(servers, `lease-${process.pid}-${leaseCount}.json`);
  writeFileSync(lease, JSON.stringify({ ...holder(process.pid, OWN_START), build: commit }));
  heldLeases.add(lease);
  return lease;
}

/**
 * @param {string | null | undefined} lease
 */
export function releaseLease(lease) {
  if (!lease) return;
  rmSync(lease, { force: true });
  heldLeases.delete(lease);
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
  let names = [];
  try {
    names = readdirSync(servers);
  } catch {
    return roots;
  }
  for (const name of names) {
    if (!/^lease-\d+-\d+\.json$/.test(name)) continue;
    const lease = readLockFile(join(servers, name));
    const build = lease?.owner ? JSON.parse(lease.text).build : null;
    if (lease?.owner && typeof build === 'string' && liveness(lease.owner.pid, lease.owner) === 'alive') {
      roots.add(build);
    } else if (lease?.owner) {
      rmSync(join(servers, name), { force: true });
    }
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
  const removed = [];
  let names;
  try {
    names = readdirSync(builds);
  } catch {
    return removed;
  }
  const inUse = liveBuildRoots(dir);
  for (const name of names) {
    if (name === keep || inUse.has(name)) continue;
    const scratch = /\.(?:tmp|trash)-(\d+)$/.exec(name);
    if (scratch) {
      if (!isAlive(Number(scratch[1]))) rmSync(join(builds, name), { recursive: true, force: true });
      continue;
    }
    const trash = join(builds, `${name}.trash-${process.pid}`);
    try {
      renameSync(join(builds, name), trash);
    } catch {
      continue;
    }
    if (liveBuildRoots(dir).has(name)) {
      renameWithRetry(trash, join(builds, name));
      continue;
    }
    rmSync(trash, { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

/**
 * @typedef {object} StepContext
 * @property {(pid: number | undefined) => void} onChild
 */

/**
 * @typedef {object} BaselineSteps
 * @property {(checkout: string, commit: string) => void | Promise<void>} prepare
 * @property {(checkout: string) => string} lockHash
 * @property {(checkout: string) => boolean} installed
 * @property {(checkout: string, context: StepContext) => void | Promise<void>} install
 * @property {(checkout: string, context: StepContext) => void | Promise<void>} build
 * @property {(checkout: string, into: string) => void | Promise<void>} snapshot
 */

/**
 * @param {string} dir
 * @param {string} commit
 */
function leasedBuild(dir, commit) {
  const lease = takeLease(dir, commit);
  const folder = buildFolder(dir, commit);
  if (existsSync(folder)) return { folder, lease };
  releaseLease(lease);
  return null;
}

/**
 * @param {{ dir: string, commit: string, steps: BaselineSteps, log?: (line: string) => void, lockOptions?: { waitMs?: number, pollMs?: number } }} options
 * @returns {Promise<{ commit: string, folder: string, lease: string, built: boolean, installed: boolean }>}
 */
export async function updateBaseline({ dir, commit, steps, log = () => {}, lockOptions = {} }) {
  if (readCurrent(dir)?.commit === commit) {
    const leased = leasedBuild(dir, commit);
    if (leased) return { commit, ...leased, built: false, installed: false };
  }

  const release = await acquireLock(dir, {
    ...lockOptions,
    onWait: (owner) => log(`baseline: waiting for another update${owner ? ` (pid ${owner.pid})` : ''} to finish.`),
  });
  try {
    if (readCurrent(dir)?.commit === commit) {
      const leased = leasedBuild(dir, commit);
      if (leased) return { commit, ...leased, built: false, installed: false };
    }

    const paths = baselinePaths(dir);
    const context = {
      onChild: (/** @type {number | undefined} */ pid) =>
        setLockChild(dir, pid ? holder(pid, startTicksOf(pid)) : null),
    };
    log(`baseline: moving to ${commit.slice(0, 12)}.`);
    await steps.prepare(paths.checkout, commit);
    const lockHash = steps.lockHash(paths.checkout);
    const previous = readCurrent(dir);
    let installed = false;
    if (previous?.lockHash !== lockHash || !steps.installed(paths.checkout)) {
      log('baseline: installing (npm ci).');
      await steps.install(paths.checkout, context);
      installed = true;
    }
    log('baseline: building without drafts.');
    await steps.build(paths.checkout, context);
    context.onChild(undefined);

    const folder = buildFolder(dir, commit);
    if (!existsSync(folder)) {
      mkdirSync(paths.builds, { recursive: true });
      const temporary = `${folder}.tmp-${process.pid}`;
      rmSync(temporary, { recursive: true, force: true });
      await steps.snapshot(paths.checkout, temporary);
      renameSync(temporary, folder);
    }
    const lease = takeLease(dir, commit);
    writeJsonAtomically(paths.current, { commit, lockHash, builtAt: new Date().toISOString() });
    const removed = pruneBuilds(dir, commit);
    if (removed.length > 0) log(`baseline: removed ${removed.length} old build${removed.length === 1 ? '' : 's'} (${removed.join(', ')}).`);
    return { commit, folder, lease, built: true, installed };
  } finally {
    release();
  }
}

const execFileAsync = promisify(execFile);

/**
 * @param {string} cwd
 */
export async function remoteMaster(cwd) {
  const { stdout } = await execFileAsync('git', ['ls-remote', 'origin', 'refs/heads/master'], { cwd, windowsHide: true });
  const commit = stdout.split(/\s/)[0];
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('baseline: origin has no master branch.');
  return commit;
}

export const FETCH_ATTEMPTS = 4;

/**
 * @param {string} cwd
 * @param {string} commit
 */
async function ensureCommit(cwd, commit) {
  const present = () =>
    execFileAsync('git', ['cat-file', '-e', `${commit}^{commit}`], { cwd, windowsHide: true }).then(
      () => true,
      () => false,
    );
  for (let attempt = 1; !(await present()); attempt++) {
    try {
      await execFileAsync('git', ['fetch', '--quiet', 'origin', 'master'], { cwd, windowsHide: true });
    } catch (error) {
      if (attempt >= FETCH_ATTEMPTS) throw error;
      await new Promise((r) => setTimeout(r, 1_000 * attempt));
    }
    if (attempt >= FETCH_ATTEMPTS && !(await present())) throw new Error(`baseline: cannot fetch ${commit}.`);
  }
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {string} cwd
 * @param {{ env?: NodeJS.ProcessEnv, onChild?: (pid: number | undefined) => void }} [options]
 */
function runOrThrow(command, args, cwd, { env = process.env, onChild } = {}) {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { cwd, env, stdio: 'inherit', windowsHide: true });
    onChild?.(child.pid);
    child.once('error', fail);
    child.once('exit', (status) => {
      onChild?.(undefined);
      if (status === 0) done(undefined);
      else fail(new Error(`baseline: \`${basename(command)} ${args.join(' ')}\` failed in ${cwd} (exit ${status}).`));
    });
  });
}

/**
 * @param {{ cwd: string, npmExecPath: string }} options
 * @returns {BaselineSteps}
 */
export function realSteps({ cwd, npmExecPath }) {
  const env = { ...process.env };
  delete env.SHOW_DRAFTS;
  return {
    async prepare(checkout, commit) {
      await ensureCommit(cwd, commit);
      if (!existsSync(join(checkout, '.git'))) {
        await runOrThrow('git', ['worktree', 'add', '--force', '--detach', checkout, commit], cwd);
      } else {
        await runOrThrow('git', ['checkout', '--quiet', '--detach', '--force', commit], checkout);
      }
    },
    lockHash(checkout) {
      return createHash('sha256').update(readFileSync(join(checkout, 'package-lock.json'))).digest('hex');
    },
    installed(checkout) {
      return checkCheckout(checkout).ok;
    },
    install(checkout, { onChild }) {
      return runOrThrow(process.execPath, [npmExecPath, 'ci', '--no-audit', '--no-fund'], checkout, { env, onChild });
    },
    build(checkout, { onChild }) {
      return runOrThrow(process.execPath, [npmExecPath, 'run', 'build'], checkout, { env, onChild });
    },
    snapshot(checkout, into) {
      cpSync(join(checkout, 'dist', 'client'), join(into, 'dist', 'client'), { recursive: true, dereference: true });
      cpSync(join(checkout, '.vercel', 'output'), join(into, '.vercel', 'output'), { recursive: true, dereference: true });
    },
  };
}
