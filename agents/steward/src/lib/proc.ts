import path from 'node:path';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { REPO_ROOT, STEWARD_DIR } from '../config.js';
import { log } from './logger.js';
import { valeBinaryPath } from '../../scripts/vale-pin.mjs';

const execFileAsync = promisify(execFile);

export interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export async function run(
  binary: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; maxBuffer?: number; input?: string } = {},
): Promise<RunResult> {
  try {
    const pending = execFileAsync(binary, args, {
      cwd: options.cwd,
      env: options.env ? { ...process.env, ...options.env } : process.env,
      windowsHide: true,
      maxBuffer: options.maxBuffer ?? 32 * 1024 * 1024,
    });
    if (options.input !== undefined) {
      pending.child.stdin?.on('error', () => {});
      pending.child.stdin?.end(options.input);
    }
    const { stdout, stderr } = await pending;
    return { stdout, stderr, exitCode: 0 };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stdout?: string; stderr?: string; code?: number | string };
    if (typeof e.code === 'number') {
      return { stdout: e.stdout ?? '', stderr: e.stderr ?? '', exitCode: e.code };
    }
    throw err;
  }
}

export async function runCancellable(
  binary: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; exactEnv?: NodeJS.ProcessEnv; signal?: AbortSignal } & KillOptions = {},
): Promise<RunResult & { output: string }> {
  const child = spawn(binary, args, {
    cwd: options.cwd,
    env: options.exactEnv ?? (options.env ? { ...process.env, ...options.env } : process.env),
    windowsHide: true,
    shell: false,
  });

  let stdout = '';
  let stderr = '';
  let output = '';
  child.stdout?.on('data', (c: Buffer) => {
    stdout += c.toString();
    output += c.toString();
  });
  child.stderr?.on('data', (c: Buffer) => {
    stderr += c.toString();
    output += c.toString();
  });

  const { exit, kill } = killableExit(child, options);
  if (options.signal?.aborted) kill();
  else options.signal?.addEventListener('abort', kill, { once: true });

  try {
    const exitCode = await exit;
    return { stdout, stderr, output, exitCode };
  } finally {
    options.signal?.removeEventListener('abort', kill);
  }
}

export const KILL_SETTLE_MS = 10_000;

export interface KillOptions {
  onKill?: () => Promise<unknown>;
  settleMs?: number;
}

export function killableExit(child: ChildProcess, options: KillOptions): { exit: Promise<number>; kill: () => void } {
  let resolve!: (code: number) => void;
  let reject!: (err: Error) => void;
  const exit = new Promise<number>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  let closed = false;
  let killed = false;
  let stopping: Promise<void> | undefined;
  let giveUp: NodeJS.Timeout | undefined;

  const abandon = () => {
    log.warn({ pid: child.pid }, 'a killed command did not close; no longer waiting for it');
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.unref();
    resolve(-1);
  };
  child.once('error', reject);
  child.once('close', (code) => {
    closed = true;
    clearTimeout(giveUp);
    void Promise.resolve(stopping).then(() => resolve(code ?? -1));
  });

  const kill = () => {
    if (closed || killed) return;
    killed = true;
    killTree(child.pid);
    const { onKill } = options;
    if (!onKill) return;
    stopping = (async () => {
      try {
        await onKill();
      } catch (err) {
        log.warn({ pid: child.pid, error: err instanceof Error ? err.message : String(err) }, 'the step after a kill failed');
      }
      if (!closed) giveUp = setTimeout(abandon, options.settleMs ?? KILL_SETTLE_MS);
    })();
  };
  return { exit, kill };
}

type Kill = (pid: number, signal: NodeJS.Signals) => unknown;

const killProcess: Kill = (pid, signal) => process.kill(pid, signal);

export function killTree(pid: number | undefined, platform: NodeJS.Platform = process.platform, kill: Kill = killProcess): void {
  if (!pid) return;
  if (platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }).unref();
    } catch (err) {
      reportKillFailure(pid, [err]);
    }
    return;
  }
  const failures: unknown[] = [];
  for (const target of [-pid, pid]) {
    try {
      kill(target, 'SIGKILL');
      return;
    } catch (err) {
      failures.push(err);
    }
  }
  reportKillFailure(pid, failures);
}

function reportKillFailure(pid: number, failures: unknown[]): void {
  const codes = failures.map((err) => (err as NodeJS.ErrnoException).code ?? 'unknown');
  const code = codes.find((c) => c !== 'ESRCH');
  if (code) log.warn({ pid, code }, 'kill failed');
}

export function tsxCommand(scriptRelPath: string): { binary: string; args: string[] } {
  const tsxCli = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  return { binary: process.execPath, args: [tsxCli, scriptRelPath] };
}

export function valeBinary(): string {
  return valeBinaryPath();
}

export function valeConfigDir(): string {
  return path.join(STEWARD_DIR, 'vale');
}
