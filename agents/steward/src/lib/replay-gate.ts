import { Worker, type WorkflowBundleOption } from '@temporalio/worker';
import type { Client } from '@temporalio/client';
import { sendHealthPing } from './health-ping.js';
import { log } from './logger.js';

export interface ReplayBounds {
  totalMs: number;
  callMs: number;
  maxRuns: number;
  maxEvents: number;
  maxBytes: number;
  concurrency: number;
}

export const REPLAY_BOUNDS: ReplayBounds = {
  totalMs: 120_000,
  callMs: 30_000,
  maxRuns: 500,
  maxEvents: 50_000,
  maxBytes: 20 * 1024 * 1024,
  concurrency: 5,
};

export interface RunRef {
  workflowId: string;
  runId: string;
  workflowType: string;
}

export interface ListedRun extends RunRef {
  historyLength: number;
  historySize?: number;
}

export interface ReplayGateSource {
  list(queues: readonly string[]): AsyncIterable<ListedRun>;
  fetchHistory(run: RunRef): Promise<unknown>;
}

export interface RunFailure extends RunRef {
  error: string;
}

export interface UnverifiedRun extends RunRef {
  reason: string;
}

export interface AlreadyFailingRun extends RunRef {
  cause: string;
  error?: string;
}

export type ReplayGateOutcome = 'verified' | 'could-not-verify';

export interface ReplayGateReport {
  outcome: ReplayGateOutcome;
  reason?: string;
  listed: number;
  checked: number;
  failures: RunFailure[];
  stillFailing: AlreadyFailingRun[];
  fixedByBundle: AlreadyFailingRun[];
  unverified: UnverifiedRun[];
  replaying?: RunRef;
  ms: number;
}

interface HistoryEventShape {
  eventType?: unknown;
  workflowTaskFailedEventAttributes?: { cause?: unknown } | null;
}

interface HistoryShape {
  events?: readonly HistoryEventShape[] | null;
}

const TASK_COMPLETED = [7, 'EVENT_TYPE_WORKFLOW_TASK_COMPLETED'];
const TASK_FAILED = [9, 'EVENT_TYPE_WORKFLOW_TASK_FAILED'];

const isType = (value: unknown, names: readonly (number | string)[]): boolean => names.includes(value as number | string);

export function lastClosedTask(history: HistoryShape): { failed: boolean; cause: string } {
  const events = history.events ?? [];
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!;
    if (isType(event.eventType, TASK_FAILED)) {
      const cause = event.workflowTaskFailedEventAttributes?.cause;
      return { failed: true, cause: cause === undefined || cause === null ? 'unknown' : String(cause) };
    }
    if (isType(event.eventType, TASK_COMPLETED)) return { failed: false, cause: '' };
  }
  return { failed: false, cause: '' };
}

class CallTimeout extends Error {}

function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CallTimeout(`${what} took longer than ${ms / 1000} s`)), ms);
    timer.unref();
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function clientSource(client: Pick<Client, 'workflow'>): ReplayGateSource {
  return {
    async *list(queues) {
      const quoted = queues.map((queue) => `"${queue}"`).join(', ');
      const query = `ExecutionStatus="Running" AND TaskQueue IN (${quoted})`;
      for await (const info of client.workflow.list({ query })) {
        yield {
          workflowId: info.workflowId,
          runId: info.runId,
          workflowType: info.type,
          historyLength: info.historyLength,
          historySize: info.historySize,
        };
      }
    },
    fetchHistory: (run) => client.workflow.getHandle(run.workflowId, run.runId).fetchHistory(),
  };
}

export interface ReplayGateInput {
  source: ReplayGateSource;
  bundle: WorkflowBundleOption;
  queues: readonly string[];
  bounds?: Partial<ReplayBounds>;
  env?: Record<string, string | undefined>;
}

interface Tracked {
  ref: RunRef;
  priorFailure: { failed: boolean; cause: string };
}

export function debugModeSet(env: Record<string, string | undefined>): boolean {
  const value = (env.TEMPORAL_DEBUG ?? '').toLowerCase();
  return value === '1' || value === 't' || value === 'true';
}

export async function replayOpenRuns(input: ReplayGateInput): Promise<ReplayGateReport> {
  const bounds = { ...REPLAY_BOUNDS, ...input.bounds };
  const started = Date.now();
  const report: ReplayGateReport = {
    outcome: 'verified',
    listed: 0,
    checked: 0,
    failures: [],
    stillFailing: [],
    fixedByBundle: [],
    unverified: [],
    ms: 0,
  };
  if (debugModeSet(input.env ?? process.env)) {
    log.warn('replay gate: TEMPORAL_DEBUG is set, which puts replay on the main thread with no time limit; not replaying');
    report.outcome = 'could-not-verify';
    report.reason = 'TEMPORAL_DEBUG is set';
    return report;
  }
  const abort = new AbortController();
  let iterator: AsyncIterableIterator<unknown> | undefined;

  const couldNot = (reason: string) => {
    report.outcome = 'could-not-verify';
    report.reason ??= reason;
  };

  const work = async () => {
    const runs: ListedRun[] = [];
    const listing = input.source.list(input.queues)[Symbol.asyncIterator]();
    try {
      for (;;) {
        const next = await withTimeout(listing.next(), bounds.callMs, 'the list call');
        if (next.done) break;
        report.listed++;
        if (runs.length >= bounds.maxRuns) {
          couldNot(`more than ${bounds.maxRuns} running runs; the first ${bounds.maxRuns} were checked`);
          break;
        }
        runs.push(next.value);
      }
    } catch (err) {
      couldNot(`listing the running runs failed: ${message(err)}`);
      return;
    } finally {
      void listing.return?.()?.catch(() => undefined);
    }

    const tracked = new Map<string, Tracked>();
    const refOf = (run: ListedRun): RunRef => ({
      workflowId: run.workflowId,
      runId: run.runId,
      workflowType: run.workflowType,
    });
    const candidates = runs.filter((run) => {
      if (run.historyLength > bounds.maxEvents || (run.historySize ?? 0) > bounds.maxBytes) {
        report.unverified.push({ ...refOf(run), reason: 'too large to replay inside the time cap' });
        return false;
      }
      return true;
    });

    async function* histories() {
      for (let at = 0; at < candidates.length; at += bounds.concurrency) {
        if (abort.signal.aborted) return;
        const chunk = candidates.slice(at, at + bounds.concurrency);
        const fetched = await Promise.all(
          chunk.map(async (run) => {
            try {
              const history = await withTimeout(input.source.fetchHistory(refOf(run)), bounds.callMs, 'a history fetch');
              if (!history || !(history as HistoryShape).events?.length) {
                report.unverified.push({ ...refOf(run), reason: 'the server returned no history' });
                return undefined;
              }
              return { run, history };
            } catch (err) {
              report.unverified.push({ ...refOf(run), reason: `fetching the history failed: ${message(err)}` });
              return undefined;
            }
          }),
        );
        for (const item of fetched) {
          if (!item || abort.signal.aborted) continue;
          const ref = refOf(item.run);
          tracked.set(ref.workflowId, { ref, priorFailure: lastClosedTask(item.history as HistoryShape) });
          report.replaying = ref;
          yield { workflowId: ref.workflowId, history: item.history };
        }
      }
    }

    try {
      const replayOptions = { workflowBundle: input.bundle, replayName: 'replay-gate', debugMode: false };
      const results = Worker.runReplayHistories(replayOptions, histories());
      iterator = results;
      for await (const result of results) {
        const entry = tracked.get(result.workflowId);
        if (!entry) continue;
        report.checked++;
        const { ref, priorFailure } = entry;
        if (priorFailure.failed) {
          const row = { ...ref, cause: priorFailure.cause, ...(result.error ? { error: result.error.message } : {}) };
          (result.error ? report.stillFailing : report.fixedByBundle).push(row);
        } else if (result.error) {
          report.failures.push({ ...ref, error: result.error.message });
        }
      }
      report.replaying = undefined;
    } catch (err) {
      couldNot(`the replay stopped: ${message(err)}`);
    }
  };

  let capTimer: NodeJS.Timeout | undefined;
  const cap = new Promise<'cap'>((resolve) => {
    capTimer = setTimeout(() => resolve('cap'), bounds.totalMs);
    capTimer.unref();
  });
  try {
    const winner = await Promise.race([work().then(() => 'done' as const), cap]);
    if (winner === 'cap') {
      abort.abort();
      couldNot(`the check passed its ${bounds.totalMs / 1000} s cap`);
      void iterator?.return?.()?.catch(() => undefined);
    }
  } catch (err) {
    couldNot(`the check failed: ${message(err)}`);
  } finally {
    clearTimeout(capTimer);
  }
  report.ms = Date.now() - started;
  return report;
}

const idOf = (run: RunRef): string => `${run.workflowId} (run ${run.runId}, ${run.workflowType})`;

export function formatReplayReport(report: ReplayGateReport, queues: readonly string[]): string[] {
  const lines = [
    `replay gate: ${report.outcome}, ${report.checked} of ${report.listed} running runs replayed on ${queues.join(', ')} in ${report.ms} ms; ` +
      `${report.failures.length} new failure(s), ${report.stillFailing.length} still failing, ` +
      `${report.fixedByBundle.length} fixed by this bundle, ${report.unverified.length} unverified`,
  ];
  if (report.reason) lines.push(`could not verify: ${report.reason}`);
  if (report.replaying) lines.push(`replaying when the check stopped: ${idOf(report.replaying)}`);
  for (const run of report.failures) lines.push(`new failure: ${idOf(run)}: ${run.error}`);
  for (const run of report.stillFailing) {
    lines.push(`already failing, still failing: ${idOf(run)}: last task failed (${run.cause}): ${run.error ?? ''}`);
  }
  for (const run of report.fixedByBundle) {
    lines.push(`already failing, fixed by this bundle: ${idOf(run)}: last task failed (${run.cause})`);
  }
  for (const run of report.unverified) lines.push(`unverified: ${idOf(run)}: ${run.reason}`);
  return lines;
}

export function announceReplayGate(
  report: ReplayGateReport,
  queues: readonly string[],
  send: typeof sendHealthPing = sendHealthPing,
  bundle?: Record<string, unknown>,
): void {
  for (const run of report.failures) {
    log.error({ ...run }, 'replay gate: run would fail on this bundle');
  }
  for (const run of report.stillFailing) log.warn({ ...run }, 'replay gate: run was already failing and still fails');
  for (const run of report.fixedByBundle) log.info({ ...run }, 'replay gate: run was already failing and this bundle fixes it');
  for (const run of report.unverified) log.warn({ ...run }, 'replay gate: run could not be verified');
  if (report.reason) log.warn({ reason: report.reason, replaying: report.replaying }, 'replay gate: could not verify');
  log.info(
    {
      outcome: report.outcome,
      queues,
      listed: report.listed,
      checked: report.checked,
      failures: report.failures.length,
      stillFailing: report.stillFailing.length,
      fixedByBundle: report.fixedByBundle.length,
      unverified: report.unverified.length,
      ms: report.ms,
      ...(bundle ? { bundle } : {}),
    },
    'replay gate',
  );
  if (report.failures.length === 0) return;
  const ids = report.failures.map((run) => `${run.workflowId}/${run.runId}`).join(', ');
  void send('run-shape', {
    ok: false,
    summary: `replay gate: ${report.failures.length} running run(s) would fail on the new workflow code: ${ids}`,
  }).catch(() => undefined);
}

export const REPLAY_GATE_ENV = 'STEWARD_REPLAY_GATE';

export type ReplayGateMode = 'report' | 'enforce' | 'off';

export const REPLAY_GATE_MODES: readonly ReplayGateMode[] = ['report', 'enforce', 'off'];

export function replayGateMode(env: Record<string, string | undefined>): { mode: ReplayGateMode; unknown?: string } {
  const raw = (env[REPLAY_GATE_ENV] ?? '').trim().toLowerCase();
  if (raw === '') return { mode: 'report' };
  if ((REPLAY_GATE_MODES as readonly string[]).includes(raw)) return { mode: raw as ReplayGateMode };
  return { mode: 'report', unknown: raw };
}

export interface ReplayGateAtStart extends ReplayGateInput {
  env?: Record<string, string | undefined>;
  run?: typeof replayOpenRuns;
  send?: typeof sendHealthPing;
  describeBundle?: Record<string, unknown>;
}

export type ReplayGateResult =
  | { status: 'skipped' }
  | { status: 'ran'; report: ReplayGateReport }
  | { status: 'errored'; error: string };

export async function runReplayGateAtStart(input: ReplayGateAtStart): Promise<ReplayGateResult> {
  const env = input.env ?? process.env;
  const { mode, unknown } = replayGateMode(env);
  if (unknown !== undefined) {
    log.warn({ variable: REPLAY_GATE_ENV, value: unknown, modes: REPLAY_GATE_MODES }, 'replay gate: unknown mode, running as report');
  }
  if (mode === 'off') {
    log.warn({ variable: REPLAY_GATE_ENV }, 'replay gate: skipped, switched off by the environment');
    return { status: 'skipped' };
  }
  try {
    const report = await (input.run ?? replayOpenRuns)(input);
    announceReplayGate(report, input.queues, input.send, input.describeBundle);
    return { status: 'ran', report };
  } catch (err) {
    log.error({ err }, 'replay gate: the check threw; starting anyway');
    return { status: 'errored', error: message(err) };
  }
}
