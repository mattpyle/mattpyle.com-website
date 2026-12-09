import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { killTree } from './proc.js';
import { initialClaudeRunState, reduceClaudeEvent, type ClaudeRunState } from './fixer.js';

export interface ClaudeRunOptions {
  command: string;
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  timeoutMs: number;
  stallMs: number;
  onActivity?: (activity: string) => void;
  onLine?: (line: string) => void;
  stdin?: string;
}

export interface ClaudeOutcome {
  exitCode: number;
  cancelled: boolean;
  timedOut: boolean;
  stalled: boolean;
  state: ClaudeRunState;
  stderrTail: string;
}

export async function runClaude(options: ClaudeRunOptions): Promise<ClaudeOutcome> {
  const child = spawn(options.command, options.argv, {
    cwd: options.cwd,
    env: options.env,
    windowsHide: true,
    shell: false,
    stdio: [options.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
  if (options.stdin !== undefined) {
    child.stdin!.on('error', () => {});
    child.stdin!.end(options.stdin);
  }

  let state = initialClaudeRunState();
  let stderrTail = '';
  let cancelled = false;
  let timedOut = false;
  let stalled = false;

  const kill = () => killTree(child.pid);
  const onAbort = () => {
    cancelled = true;
    kill();
  };

  let stallTimer: NodeJS.Timeout | undefined;
  const touch = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      stalled = true;
      kill();
    }, options.stallMs);
  };

  createInterface({ input: child.stdout! }).on('line', (line) => {
    touch();
    state = reduceClaudeEvent(state, line);
    options.onLine?.(line);
    options.onActivity?.(state.lastActivity);
  });
  child.stderr!.on('data', (c: Buffer) => {
    touch();
    stderrTail = (stderrTail + c.toString()).slice(-4000);
  });

  if (options.signal.aborted) onAbort();
  else options.signal.addEventListener('abort', onAbort, { once: true });
  const deadline = setTimeout(() => {
    timedOut = true;
    kill();
  }, options.timeoutMs);
  touch();

  try {
    const exitCode = await new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve(code ?? -1));
    });
    return { exitCode, cancelled, timedOut, stalled, state, stderrTail };
  } finally {
    clearTimeout(deadline);
    clearTimeout(stallTimer);
    options.signal.removeEventListener('abort', onAbort);
  }
}
