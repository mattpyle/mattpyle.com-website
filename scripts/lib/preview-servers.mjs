import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SERVE_SCRIPT = fileURLToPath(new URL('../serve-built-site.mjs', import.meta.url));
export const SERVE_SCRIPT_NAME = 'serve-built-site.mjs';
export const REGISTRY_ENV = 'PREVIEW_SERVER_REGISTRY';
export const STARTED_FROM_ENV = 'PREVIEW_SERVER_STARTED_FROM';
export const CREATION_SLACK_MS = 2_000;

/**
 * @param {string} cwd
 * @returns {string | null}
 */
export function checkoutRegistry(cwd) {
  try {
    const gitDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-dir'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return gitDir ? join(gitDir, 'preview-servers') : null;
  } catch {
    return null;
  }
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {string} cwd
 * @returns {string[]}
 */
export function registriesFor(env, cwd) {
  const named = (env[REGISTRY_ENV] ?? '').split(delimiter).filter(Boolean);
  if (named.length > 0) return named;
  const own = checkoutRegistry(cwd);
  return own ? [own] : [];
}

/**
 * @param {string} registry
 * @param {{ pid: number, port: number, host: string, root: string, cwd: string, startedFrom?: string, startedAt: string, argv: string[] }} record
 */
export function writeRecord(registry, record) {
  mkdirSync(registry, { recursive: true });
  const file = join(registry, `${record.pid}.json`);
  const temporary = `${file}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`);
  renameSync(temporary, file);
}

/**
 * @param {string} registry
 * @param {number} pid
 */
export function removeRecord(registry, pid) {
  rmSync(join(registry, `${pid}.json`), { force: true });
}

/**
 * @param {string} registry
 */
export function readRecords(registry) {
  let names;
  try {
    names = readdirSync(registry);
  } catch {
    return [];
  }
  const records = [];
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    try {
      const record = JSON.parse(readFileSync(join(registry, name), 'utf8'));
      if (Number.isInteger(record.pid) && Number.isInteger(record.port)) records.push(record);
    } catch {
      continue;
    }
  }
  return records.sort((a, b) => a.pid - b.pid);
}

/**
 * @param {number} pid
 */
export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === 'EPERM';
  }
}

/**
 * @param {number} pid
 * @returns {{ commandLine: string | null, createdAt: Date | null, startTicks?: string | null } | null}
 */
export function processInfo(pid) {
  if (!isAlive(pid)) return null;
  try {
    if (process.platform === 'win32') return windowsProcessInfo(pid);
    if (process.platform === 'linux') return linuxProcessInfo(pid);
    return psProcessInfo(pid);
  } catch {
    return isAlive(pid) ? { commandLine: null, createdAt: null } : null;
  }
}

/**
 * @param {number} pid
 */
function windowsProcessInfo(pid) {
  const script =
    `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; ` +
    'if ($p) { [Console]::Out.WriteLine($p.CreationDate.ToUniversalTime().ToString("o")); [Console]::Out.Write($p.CommandLine) }';
  const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  if (!output.trim()) return isAlive(pid) ? { commandLine: null, createdAt: null } : null;
  const newline = output.indexOf('\n');
  const created = new Date(output.slice(0, newline).trim());
  const commandLine = output.slice(newline + 1).trim();
  return {
    commandLine: commandLine || null,
    createdAt: Number.isNaN(created.getTime()) ? null : created,
  };
}

/**
 * @param {number} pid
 */
function linuxProcessInfo(pid) {
  const commandLine = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean).join(' ');
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const startTicks = Number(fields[19]);
  const bootLine = readFileSync('/proc/stat', 'utf8').split('\n').find((line) => line.startsWith('btime '));
  const bootSeconds = Number(bootLine?.split(' ')[1]);
  const ticksPerSecond = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim()) || 100;
  const createdAt =
    Number.isFinite(startTicks) && Number.isFinite(bootSeconds)
      ? new Date((bootSeconds + startTicks / ticksPerSecond) * 1000)
      : null;
  return { commandLine: commandLine || null, createdAt, startTicks: Number.isFinite(startTicks) ? String(startTicks) : null };
}

/**
 * @param {number} pid
 */
function psProcessInfo(pid) {
  const commandLine = execFileSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' }).trim();
  const started = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).trim();
  const createdAt = new Date(started);
  return { commandLine: commandLine || null, createdAt: Number.isNaN(createdAt.getTime()) ? null : createdAt };
}

/**
 * @param {{ pid: number, port: number, startedAt: string }} record
 * @param {{ commandLine: string | null, createdAt: Date | null } | null} info
 * @returns {'ours' | 'gone' | 'unreadable' | 'other'}
 */
export function judgeProcess(record, info) {
  if (info === null) return 'gone';
  if (info.commandLine === null || info.createdAt === null) return 'unreadable';
  if (!info.commandLine.includes(SERVE_SCRIPT_NAME)) return 'other';
  const portArgument = /--port[= ]+"?(\d+)/.exec(info.commandLine);
  if (portArgument && Number(portArgument[1]) !== record.port) return 'other';
  const startedAt = Date.parse(record.startedAt);
  if (!Number.isFinite(startedAt) || info.createdAt.getTime() > startedAt + CREATION_SLACK_MS) return 'unreadable';
  return 'ours';
}

/**
 * @param {number} pid
 * @returns {string | null}
 */
export function startTicksOf(pid) {
  if (process.platform !== 'linux') return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    return ticks && /^\d+$/.test(ticks) ? ticks : null;
  } catch {
    return null;
  }
}

/**
 * @param {{ commandLine: string | null, createdAt: Date | null, startTicks?: string | null } | null} info
 * @param {{ since: string, start?: string | null }} holder
 * @returns {'alive' | 'gone' | 'reused'}
 */
export function judgeLiveness(info, holder) {
  if (info === null) return 'gone';
  if (holder.start && info.startTicks) return info.startTicks === holder.start ? 'alive' : 'reused';
  const sinceMs = Date.parse(holder.since);
  if (info.createdAt === null || !Number.isFinite(sinceMs)) return 'alive';
  return info.createdAt.getTime() > sinceMs + CREATION_SLACK_MS ? 'reused' : 'alive';
}

/**
 * @param {number} pid
 * @param {{ since: string, start?: string | null }} holder
 */
export function liveness(pid, holder) {
  return judgeLiveness(processInfo(pid), holder);
}

/**
 * @param {{ pid: number, port: number, startedAt: string }} record
 */
export function recordStatus(record) {
  return judgeProcess(record, processInfo(record.pid));
}

/**
 * @param {number} port
 * @param {string} [host]
 */
export function portOpen(port, host = '127.0.0.1') {
  return new Promise((done) => {
    const socket = connect({ port, host });
    socket.setTimeout(1_000);
    socket.once('connect', () => {
      socket.destroy();
      done(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      done(false);
    });
    socket.once('error', () => done(false));
  });
}

/**
 * @param {() => boolean | Promise<boolean>} condition
 * @param {number} timeoutMs
 */
async function waitUntil(condition, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return condition();
}

/**
 * @param {string} registry
 * @param {{ pid: number, port: number, host?: string, startedAt: string }} record
 * @returns {Promise<{ pid: number, port: number, outcome: 'stopped' | 'gone' | 'unreadable' | 'other' | 'port-open' }>}
 */
export async function stopRecorded(registry, record) {
  const status = recordStatus(record);
  const host = record.host ?? '127.0.0.1';
  if (status === 'unreadable') return { pid: record.pid, port: record.port, outcome: 'unreadable' };
  if (status !== 'ours') {
    removeRecord(registry, record.pid);
    return { pid: record.pid, port: record.port, outcome: status };
  }
  try {
    process.kill(record.pid);
  } catch {
    return { pid: record.pid, port: record.port, outcome: 'unreadable' };
  }
  const exited = await waitUntil(() => !isAlive(record.pid), 5_000);
  const closed = await waitUntil(async () => !(await portOpen(record.port, host)), 5_000);
  removeRecord(registry, record.pid);
  return { pid: record.pid, port: record.port, outcome: exited && closed ? 'stopped' : 'port-open' };
}

export function freePort() {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = /** @type {import('node:net').AddressInfo} */ (probe.address());
      probe.close(() => resolvePort(port));
    });
  });
}

/**
 * @param {{ root: string, cwd: string, port?: number, fixtures?: boolean, registries: string[], detached?: boolean, env?: NodeJS.ProcessEnv, stdio?: import('node:child_process').StdioOptions, timeoutMs?: number, startedFrom?: string }} options
 */
export async function startServer({
  root,
  cwd,
  port,
  fixtures = false,
  registries,
  detached = false,
  env = process.env,
  stdio = 'ignore',
  timeoutMs = 30_000,
  startedFrom = process.cwd(),
}) {
  const chosen = port ?? (await freePort());
  const args = [SERVE_SCRIPT, '--root', resolve(root), '--port', String(chosen), '--host', '127.0.0.1'];
  if (fixtures) args.push('--fixtures');
  const child = spawn(process.execPath, args, {
    cwd,
    env: { ...env, [REGISTRY_ENV]: registries.join(delimiter), [STARTED_FROM_ENV]: startedFrom },
    detached,
    stdio,
    windowsHide: true,
  });
  const origin = `http://127.0.0.1:${chosen}`;
  let exited = false;
  child.once('exit', () => {
    exited = true;
  });
  child.once('error', () => {
    exited = true;
  });
  const ready = await waitUntil(
    async () =>
      exited ||
      (registries.every((registry) => readRecords(registry).some((r) => r.pid === child.pid)) &&
        (await portOpen(chosen))),
    timeoutMs,
  );
  if (!ready || exited) {
    if (!exited) child.kill();
    throw new Error(`the server did not start on ${origin}${exited ? ': it exited' : ''}`);
  }
  if (detached) child.unref();
  return { child, pid: /** @type {number} */ (child.pid), port: chosen, origin };
}
