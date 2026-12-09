import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { REPO_ROOT, STEWARD_DIR } from '../config.js';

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
  options: { cwd?: string; env?: NodeJS.ProcessEnv; exactEnv?: NodeJS.ProcessEnv; signal?: AbortSignal } = {},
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

  const onAbort = () => killTree(child.pid);
  options.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const exitCode = await new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve(code ?? -1));
    });
    return { stdout, stderr, output, exitCode };
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
  }
}

export function killTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }).unref();
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch {
  }
}

export function tsxCommand(scriptRelPath: string): { binary: string; args: string[] } {
  const tsxCli = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  return { binary: process.execPath, args: [tsxCli, scriptRelPath] };
}

export function valeBinary(): string {
  return path.join(STEWARD_DIR, 'bin', process.platform === 'win32' ? 'vale.exe' : 'vale');
}

export function valeConfigDir(): string {
  return path.join(STEWARD_DIR, 'vale');
}
