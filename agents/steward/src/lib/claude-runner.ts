import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { log } from './logger.js';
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
  interrupt?: { send: () => Promise<unknown>; graceMs: number };
}

export interface ClaudeOutcome {
  exitCode: number;
  cancelled: boolean;
  timedOut: boolean;
  stalled: boolean;
  state: ClaudeRunState;
  stderrTail: string;
}

// platform: Claude Code prints a tool_progress heartbeat every 30 seconds while a command runs, with nothing new from the command or the model.
function isHeartbeat(line: string): boolean {
  if (!line.includes('"heartbeat"')) return false;
  try {
    const event = JSON.parse(line);
    return event?.type === 'tool_progress' && event.heartbeat === true;
  } catch {
    return false;
  }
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
  let closed = false;
  let swept = false;
  child.once('close', () => {
    closed = true;
  });
  const stop = () => {
    if (!closed) swept = true;
    kill();
  };
  const onAbort = () => {
    cancelled = true;
    stop();
  };

  let interrupted = false;
  let graceTimer: NodeJS.Timeout | undefined;
  let stallTimer: NodeJS.Timeout | undefined;
  let deadline: NodeJS.Timeout | undefined;
  const stopWithGrace = () => {
    const { interrupt } = options;
    if (closed) return;
    if (!interrupt) return stop();
    interrupted = true;
    clearTimeout(stallTimer);
    clearTimeout(deadline);
    graceTimer = setTimeout(stop, interrupt.graceMs);
    void interrupt.send().catch((err: unknown) => {
      log.warn({ pid: child.pid, error: err instanceof Error ? err.message : String(err) }, 'the interrupt failed; killing now');
      stop();
    });
  };
  const touch = () => {
    if (interrupted) return;
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      stalled = true;
      stopWithGrace();
    }, options.stallMs);
  };

  createInterface({ input: child.stdout! }).on('line', (line) => {
    if (!isHeartbeat(line)) touch();
    state = reduceClaudeEvent(state, line, redact);
    options.onLine?.(line);
    options.onActivity?.(state.lastActivity);
    if (interrupted && state.isError !== null) stop();
  });
  child.stderr!.on('data', (c: Buffer) => {
    touch();
    stderrTail = (stderrTail + c.toString()).slice(-4000);
  });

  if (options.signal.aborted) onAbort();
  else options.signal.addEventListener('abort', onAbort, { once: true });
  deadline = setTimeout(() => {
    timedOut = true;
    stopWithGrace();
  }, options.timeoutMs);
  touch();

  try {
    const exitCode = await exit;
    clearTimeout(graceTimer);
    if (interrupted && !swept) {
      await options.onKill?.().catch((err: unknown) => {
        log.warn({ pid: child.pid, error: err instanceof Error ? err.message : String(err) }, 'the step after an interrupt failed');
      });
    }
    return { exitCode, cancelled, timedOut, stalled, state, stderrTail };
  } finally {
    clearTimeout(graceTimer);
    clearTimeout(deadline);
    clearTimeout(stallTimer);
    options.signal.removeEventListener('abort', onAbort);
  }
}
