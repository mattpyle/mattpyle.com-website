import { defaultPayloadConverter } from '@temporalio/common';
import { optionalTsToDate } from '@temporalio/common/lib/time';

export const COMMAND_TEXT_MAX = 160;
export const COMMAND_LOG_TEXT_MAX = 2_000;
export const COMMANDS_KEPT = 60;
export const COMMANDS_KEPT_FIRST = 10;
export const COMMANDS_BYTES_MAX = 16 * 1024;
export const RECENT_COMMANDS_MAX = 8;
export const RECENT_BYTES_MAX = 2 * 1024;

export type CommandNote = 'did not finish' | 'timed out' | 'moved to background';

export interface AgentCommand {
  command: string;
  startedAt: string;
  durationMs: number | null;
  exitCode: number | null;
  note?: CommandNote;
}

export interface CommandList {
  first: AgentCommand[];
  dropped: number;
  latest: AgentCommand[];
}

export interface LookRun {
  label: string | null;
  ok: boolean | null;
  exitCode: number | null;
  durationMs: number | null;
}

export interface CommandWatcherOptions {
  now?: () => number;
  redact?: (text: string) => string;
  onStart?: (text: string, command: AgentCommand) => void;
  onEnd?: (text: string, command: AgentCommand) => void;
}

interface Tracked {
  text: string;
  entry: AgentCommand;
  startedMs: number;
  look: LookRun | null;
}

const EXIT_CODE = /^(?:Error: )?Exit code (\d+)/i;
const TIMED_OUT = /^(?:(?:Error: )?Exit code \d+\s+)?Command timed out after/i;
const MOVED_TO_BACKGROUND = /^Command (?:running in background|[^\n]*moved to the background)/i;

const clipTo = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function lookLabel(command: string): string | null {
  const match = command.match(/--label[= ]+["']?([A-Za-z0-9_.-]+)/);
  return match ? match[1] : null;
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((block) => (typeof block?.text === 'string' ? block.text : '')).join('\n');
  return '';
}

export function capCommands(all: AgentCommand[]): CommandList {
  let first = all.slice(0, COMMANDS_KEPT_FIRST);
  let latest = all.slice(COMMANDS_KEPT_FIRST).slice(-(COMMANDS_KEPT - COMMANDS_KEPT_FIRST));
  const list = (): CommandList => ({ first, dropped: all.length - first.length - latest.length, latest });
  while (bytes(list()) > COMMANDS_BYTES_MAX && first.length + latest.length > 0) {
    if (latest.length > first.length) latest = latest.slice(1);
    else first = first.slice(0, -1);
  }
  return list();
}

export class CommandWatcher {
  readonly #all: Tracked[] = [];
  readonly #open = new Map<string, Tracked>();
  readonly #options: CommandWatcherOptions;
  readonly #now: () => number;

  constructor(options: CommandWatcherOptions = {}) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  line(line: string): void {
    let event: any;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    const content = event?.message?.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (event.type === 'assistant' && block?.type === 'tool_use' && typeof block.input?.command === 'string') this.#start(block.id, block.input.command);
      if (event.type === 'user' && block?.type === 'tool_result' && typeof block.tool_use_id === 'string') this.#end(block.tool_use_id, block);
    }
  }

  #start(id: unknown, raw: string): void {
    const redacted = (this.#options.redact?.(raw) ?? raw).replace(/\s+/g, ' ').trim();
    const startedMs = this.#now();
    const look = /\bnpm run look\b/.test(redacted) ? { label: lookLabel(redacted), ok: null, exitCode: null, durationMs: null } : null;
    const entry: AgentCommand = { command: clipTo(redacted, COMMAND_TEXT_MAX), startedAt: new Date(startedMs).toISOString(), durationMs: null, exitCode: null };
    const tracked: Tracked = { text: clipTo(redacted, COMMAND_LOG_TEXT_MAX), entry, startedMs, look };
    this.#all.push(tracked);
    if (typeof id === 'string') this.#open.set(id, tracked);
    this.#options.onStart?.(tracked.text, { ...entry });
  }

  #end(id: string, block: { is_error?: unknown; content?: unknown }): void {
    const tracked = this.#open.get(id);
    if (!tracked) return;
    this.#open.delete(id);
    const { entry, look } = tracked;
    const ok = block.is_error !== true;
    const text = resultText(block.content);
    entry.durationMs = this.#now() - tracked.startedMs;
    if (MOVED_TO_BACKGROUND.test(text)) {
      entry.note = 'moved to background';
    } else {
      const exit = ok ? null : text.match(EXIT_CODE);
      entry.exitCode = ok ? 0 : exit ? Number(exit[1]) : null;
      if (!ok && TIMED_OUT.test(text)) entry.note = 'timed out';
    }
    if (look) {
      look.ok = entry.note === 'moved to background' ? null : ok;
      look.exitCode = entry.exitCode;
      look.durationMs = entry.durationMs;
    }
    this.#options.onEnd?.(tracked.text, { ...entry });
  }

  stop(): void {
    for (const [id, tracked] of this.#open) {
      this.#open.delete(id);
      tracked.entry.note = 'did not finish';
      tracked.entry.durationMs = this.#now() - tracked.startedMs;
      this.#options.onEnd?.(tracked.text, { ...tracked.entry });
    }
  }

  list(): CommandList {
    return capCommands(this.#all.map((tracked) => ({ ...tracked.entry })));
  }

  recent(): AgentCommand[] {
    let recent = this.#all.slice(-RECENT_COMMANDS_MAX).map((tracked) => ({ ...tracked.entry }));
    while (recent.length > 0 && bytes(recent) > RECENT_BYTES_MAX) recent = recent.slice(1);
    return recent;
  }

  looks(): LookRun[] {
    return this.#all.flatMap((tracked) => (tracked.look ? [{ ...tracked.look }] : []));
  }
}

export function durationText(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function commandLine(entry: AgentCommand): string {
  const exit = entry.exitCode === null ? null : `exit ${entry.exitCode}`;
  const result = entry.note ? `${entry.note}${exit ? ` (${exit})` : ''}` : (exit ?? (entry.durationMs === null ? 'running' : 'no exit code'));
  const took = entry.durationMs === null ? '' : durationText(entry.durationMs);
  return `${entry.startedAt.slice(11, 19)}  ${took.padStart(7)}  ${result.padEnd(14)}  ${entry.command}`;
}

export function commandListLines(list: CommandList): string[] {
  const total = list.first.length + list.dropped + list.latest.length;
  if (total === 0) return ['commands: none'];
  return [
    `commands: ${total} (start in UTC, time taken, result)`,
    ...list.first.map((entry) => `  ${commandLine(entry)}`),
    ...(list.dropped > 0 ? [`  … ${list.dropped} not kept here; the worker log has every command`] : []),
    ...list.latest.map((entry) => `  ${commandLine(entry)}`),
  ];
}

export interface WorkHeartbeat {
  part: string | null;
  step: string;
  stepAt?: string;
  recent?: AgentCommand[];
}

export function runningWorkLines(beat: Partial<WorkHeartbeat> | null, attempt: number, heartbeatAtMs: number | null, nowMs: number): string[] {
  if (!beat?.step) return [`fixWork: attempt ${attempt}, no heartbeat yet`];
  const since = beat.stepAt ? Date.parse(beat.stepAt) : Number.NaN;
  const age = Number.isFinite(since) ? ` for ${durationText(nowMs - since)}` : '';
  const heard = heartbeatAtMs === null ? '' : ` (heartbeat ${durationText(nowMs - heartbeatAtMs)} ago)`;
  const recent = beat.recent ?? [];
  return [
    `fixWork: attempt ${attempt}, ${beat.part ?? 'no'} part`,
    `step: ${beat.step}${age}${heard}`,
    ...(recent.length > 0 ? ['recent commands (start in UTC, time taken, result)', ...recent.map((entry) => `  ${commandLine(entry)}`)] : []),
  ];
}

export interface EndedWork {
  commands?: CommandList;
  claude?: { model: string | null; claudeCodeVersion?: string | null; costUsd: number | null; numTurns: number | null } | null;
}

export function endedWorkLines(work: EndedWork | null | undefined): string[] {
  if (!work?.commands) return [];
  const claude = work.claude;
  const agent = claude
    ? [
        [
          `agent: ${claude.model ?? 'model unknown'}`,
          `Claude Code ${claude.claudeCodeVersion ?? 'version unknown'}`,
          claude.costUsd === null ? 'cost unknown' : `$${claude.costUsd.toFixed(2)}`,
          `${claude.numTurns ?? '?'} turns`,
        ].join(', '),
      ]
    : [];
  return [...agent, ...commandListLines(work.commands)];
}

export interface FixChildHandle {
  describe(): Promise<{
    status: { name: string };
    raw: {
      pendingActivities?: Array<{
        activityType?: { name?: string | null } | null;
        attempt?: number | null;
        heartbeatDetails?: { payloads?: Parameters<typeof defaultPayloadConverter.fromPayload>[0][] | null } | null;
        lastHeartbeatTime?: Parameters<typeof optionalTsToDate>[0];
      }> | null;
    };
  }>;
  result(): Promise<unknown>;
}

export async function fixWorkStatusLines(child: FixChildHandle, nowMs: number): Promise<string[]> {
  try {
    const described = await child.describe();
    const pending = described.raw.pendingActivities?.find((activity) => activity.activityType?.name === 'fixWork');
    if (pending) {
      const payload = pending.heartbeatDetails?.payloads?.[0];
      const beat = payload ? defaultPayloadConverter.fromPayload<Partial<WorkHeartbeat>>(payload) : null;
      return runningWorkLines(beat, pending.attempt ?? 1, optionalTsToDate(pending.lastHeartbeatTime)?.getTime() ?? null, nowMs);
    }
    if (described.status.name !== 'COMPLETED') return [];
    return endedWorkLines(((await child.result()) as { work?: EndedWork | null }).work);
  } catch (err) {
    return [`fix child not read: ${err instanceof Error ? err.message : String(err)}`];
  }
}
