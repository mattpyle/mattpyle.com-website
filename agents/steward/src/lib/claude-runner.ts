import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { killableExit, type KillOptions } from './proc.js';
import { initialClaudeRunState, reduceClaudeEvent, redactSecrets, type ClaudeRunState } from './fixer.js';

export interface ClaudeRunOptions extends KillOptions {
  command: string;
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  timeoutMs: number;
  stallMs: number;
  onActivity?: (activity: string) => void;
  onLine?: (line: string) => void;
  redact?: (text: string) => string;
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

  const redact = options.redact ?? ((text: string) => redactSecrets(text, process.env));
  let state = initialClaudeRunState();
  let stderrTail = '';
  let cancelled = false;
  let timedOut = false;
  let stalled = false;

  const { exit, kill } = killableExit(child, options);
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
    state = reduceClaudeEvent(state, line, redact);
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
    const exitCode = await exit;
    return { exitCode, cancelled, timedOut, stalled, state, stderrTail };
  } finally {
    clearTimeout(deadline);
    clearTimeout(stallTimer);
    options.signal.removeEventListener('abort', onAbort);
  }
}
