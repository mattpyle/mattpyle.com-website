import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { sendHealthPing } from './health-ping.js';
import { log } from './logger.js';
import type { ReplayGateMode, ReplayGateResult } from './replay-gate.js';

export const READINESS_HOLD_ENV = 'STEWARD_READINESS_HOLD';
export const COMMIT_SHA_ENV = 'RAILWAY_GIT_COMMIT_SHA';
export const PORT_ENV = 'PORT';

export const REFUSAL_FALLBACK_MS = 10 * 60_000;
export const REFUSAL_RECHECK_MS = 60_000;
export const DESCRIBE_TIMEOUT_MS = 30_000;

const FULL_SHA = /^[0-9a-f]{40}$/;

export type HoldState = { set: false } | { set: true; matches: boolean; reason: string };

export function readinessHold(env: Record<string, string | undefined>): HoldState {
  const value = (env[READINESS_HOLD_ENV] ?? '').trim();
  if (value === '') return { set: false };
  const commit = (env[COMMIT_SHA_ENV] ?? '').trim();
  if (!FULL_SHA.test(value)) {
    return { set: true, matches: false, reason: `${READINESS_HOLD_ENV} is not a full 40-character lower-case commit SHA` };
  }
  if (commit === '') return { set: true, matches: false, reason: `${COMMIT_SHA_ENV} is unset` };
  if (value !== commit) {
    return { set: true, matches: false, reason: `${READINESS_HOLD_ENV} names a commit other than this deployment's` };
  }
  return { set: true, matches: true, reason: `held by ${READINESS_HOLD_ENV} for this commit` };
}

export interface GateCounts {
  status: ReplayGateResult['status'];
  outcome?: string;
  listed: number;
  checked: number;
  failures: number;
  stillFailing: number;
  fixedByBundle: number;
  unverified: number;
}

export function gateCounts(gate: ReplayGateResult): GateCounts {
  if (gate.status !== 'ran') {
    return { status: gate.status, listed: 0, checked: 0, failures: 0, stillFailing: 0, fixedByBundle: 0, unverified: 0 };
  }
  const { report } = gate;
  return {
    status: gate.status,
    outcome: report.outcome,
    listed: report.listed,
    checked: report.checked,
    failures: report.failures.length,
    stillFailing: report.stillFailing.length,
    fixedByBundle: report.fixedByBundle.length,
    unverified: report.unverified.length,
  };
}

export interface StartFacts {
  mode: ReplayGateMode;
  hold: HoldState;
  bundleFallback: boolean;
  bundleReason?: string;
  gate: ReplayGateResult;
}

export type StartRule =
  | 'off'
  | 'hold'
  | 'missing-bundle'
  | 'new-failure'
  | 'errored'
  | 'could-not-verify'
  | 'still-failing'
  | 'unverified'
  | 'verified';

export interface StartDecision {
  action: 'serve' | 'refuse';
  rule: StartRule;
  reason: string;
  alert?: string;
  warn?: string;
}

export const RULE_TEXT: Readonly<Record<StartRule, string>> = {
  off: 'the replay gate is switched off',
  hold: 'held by STEWARD_READINESS_HOLD for this commit',
  'missing-bundle': 'the image has no readable workflow bundle file',
  'new-failure': 'a running run would fail on this bundle',
  errored: 'the replay check threw',
  'could-not-verify': 'the replay check could not verify',
  'still-failing': 'a run still fails, or one is unverified',
  unverified: 'a run is unverified',
  verified: 'the replay check verified every running run',
};

export const FALLBACK_TEXT = 'refused, then served because no other worker polled the queue';

export function decideStart(facts: StartFacts): StartDecision {
  const enforce = facts.mode === 'enforce';
  const { gate } = facts;
  if (facts.mode === 'off' || gate.status === 'skipped') {
    return { action: 'serve', rule: 'off', reason: 'the replay gate is switched off' };
  }
  if (facts.hold.set && facts.hold.matches) {
    return { action: 'refuse', rule: 'hold', reason: facts.hold.reason };
  }
  if (facts.bundleFallback) {
    const reason = `the image has no readable workflow bundle file${facts.bundleReason ? `: ${facts.bundleReason}` : ''}`;
    return { action: enforce ? 'refuse' : 'serve', rule: 'missing-bundle', reason };
  }
  if (gate.status === 'errored') {
    const reason = `the replay check threw: ${gate.error}`;
    return { action: 'serve', rule: 'errored', reason, ...(enforce ? { alert: `replay gate: serving without proof: ${reason}` } : {}) };
  }
  const { report } = gate;
  if (report.failures.length > 0) {
    const reason = `${report.failures.length} running run(s) would fail on this bundle`;
    return { action: enforce ? 'refuse' : 'serve', rule: 'new-failure', reason };
  }
  if (report.outcome === 'could-not-verify') {
    const reason = `the replay check could not verify: ${report.reason ?? 'no reason given'}`;
    return {
      action: 'serve',
      rule: 'could-not-verify',
      reason,
      ...(enforce ? { alert: `replay gate: serving without proof: ${reason}` } : {}),
    };
  }
  if (report.stillFailing.length > 0 || report.unverified.length > 0) {
    const reason = `${report.stillFailing.length} run(s) still failing and ${report.unverified.length} run(s) unverified`;
    return {
      action: 'serve',
      rule: report.stillFailing.length > 0 ? 'still-failing' : 'unverified',
      reason,
      ...(enforce ? { warn: `replay gate: serving with ${reason}` } : {}),
    };
  }
  return { action: 'serve', rule: 'verified', reason: 'the replay check verified every running run' };
}

export type ReadinessState = 'starting' | 'gating' | 'ready' | 'refused' | 'draining';

export interface PollingWorker {
  getState(): string;
}

export interface ReadinessBody {
  state: ReadinessState;
  mode: ReplayGateMode;
  reason?: string;
  counts?: GateCounts;
  bundleSha256?: string;
}

export class Readiness {
  state: ReadinessState = 'starting';
  rule?: StartRule;
  fellBack = false;
  counts?: GateCounts;
  bundleSha256?: string;
  private workers: readonly PollingWorker[] = [];

  constructor(readonly mode: ReplayGateMode) {}

  gating(): void {
    if (this.state !== 'draining') this.state = 'gating';
  }

  record(decision: StartDecision, counts: GateCounts, bundleSha256: string): void {
    this.rule = decision.rule;
    this.counts = counts;
    this.bundleSha256 = bundleSha256;
  }

  refuse(): void {
    if (this.state !== 'draining') this.state = 'refused';
  }

  serve(workers: readonly PollingWorker[], fellBack = false): void {
    this.workers = workers;
    this.fellBack = fellBack;
    if (this.state !== 'draining') this.state = 'ready';
  }

  drain(): void {
    this.state = 'draining';
  }

  answer(): { status: 200 | 503; body: ReadinessBody } {
    const polling = this.workers.length > 0 && this.workers.every((worker) => worker.getState() === 'RUNNING');
    const body: ReadinessBody = {
      state: this.state,
      mode: this.mode,
      ...(this.rule !== undefined ? { reason: `${this.rule}: ${this.fellBack ? FALLBACK_TEXT : RULE_TEXT[this.rule]}` } : {}),
      ...(this.counts ? { counts: this.counts } : {}),
      ...(this.bundleSha256 ? { bundleSha256: this.bundleSha256 } : {}),
    };
    return { status: this.state === 'ready' && polling ? 200 : 503, body };
  }
}

export type StopSignal = 'SIGTERM' | 'SIGINT';

export const STOP_SIGNALS: readonly StopSignal[] = ['SIGTERM', 'SIGINT'];

export interface SignalSource {
  on(signal: StopSignal, listener: (signal: StopSignal) => void): unknown;
  off(signal: StopSignal, listener: (signal: StopSignal) => void): unknown;
}

export const processSignals: SignalSource = {
  on: (signal, listener) => process.on(signal, listener),
  off: (signal, listener) => process.off(signal, listener),
};

export function drainOnStop(readiness: Readiness, signals: SignalSource = processSignals): () => void {
  const onSignal = () => readiness.drain();
  for (const signal of STOP_SIGNALS) signals.on(signal, onSignal);
  return () => {
    for (const signal of STOP_SIGNALS) signals.off(signal, onSignal);
  };
}

export interface ReadinessListener {
  port?: number;
  host?: string;
  reason?: string;
  close(): Promise<void>;
}

const noListener = (reason: string): ReadinessListener => ({ reason, close: async () => undefined });

function parsePort(raw: string): number | undefined {
  if (!/^\d+$/.test(raw)) return undefined;
  const port = Number(raw);
  return port <= 65_535 ? port : undefined;
}

function listen(server: http.Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

export async function startReadinessListener(
  env: Record<string, string | undefined>,
  readiness: Readiness,
  options: { hosts?: readonly string[] } = {},
): Promise<ReadinessListener> {
  const raw = (env[PORT_ENV] ?? '').trim();
  if (raw === '') {
    const listener = noListener(`${PORT_ENV} is unset`);
    log.info({ port: 'none', reason: listener.reason }, 'readiness listener');
    return listener;
  }
  const port = parsePort(raw);
  if (port === undefined) {
    const listener = noListener(`${PORT_ENV} is not a port number`);
    log.warn({ port: 'none', reason: listener.reason }, 'readiness listener');
    return listener;
  }
  const server = http.createServer((_request, response) => {
    const { status, body } = readiness.answer();
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    response.end(JSON.stringify(body));
  });
  const errors: string[] = [];
  for (const host of options.hosts ?? ['::', '0.0.0.0']) {
    try {
      await listen(server, port, host);
      const bound = (server.address() as AddressInfo).port;
      log.info({ port: bound, host }, 'readiness listener');
      return {
        port: bound,
        host,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
      };
    } catch (err) {
      errors.push(`${host}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const listener = noListener(`could not bind ${PORT_ENV} ${port}: ${errors.join('; ')}`);
  log.error({ port: 'none', reason: listener.reason }, 'readiness listener');
  return listener;
}

export const TASK_QUEUE_KIND_NORMAL = 1;
export const TASK_QUEUE_TYPE_WORKFLOW = 1;
export const TASK_QUEUE_TYPE_ACTIVITY = 2;

export interface TaskQueueDescriber {
  describeTaskQueue(request: {
    namespace: string;
    taskQueue: { name: string; kind: number };
    taskQueueType: number;
  }): Promise<{ pollers?: readonly unknown[] | null }>;
}

function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`describeTaskQueue took longer than ${ms / 1000} s`)), ms);
    timer.unref();
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

export interface PollerCounts {
  workflow: number;
  activity: number;
}

export async function queuePollers(
  service: TaskQueueDescriber,
  namespace: string,
  queue: string,
  timeoutMs: number = DESCRIBE_TIMEOUT_MS,
): Promise<PollerCounts> {
  const count = async (taskQueueType: number) => {
    const response = await withDeadline(
      service.describeTaskQueue({ namespace, taskQueue: { name: queue, kind: TASK_QUEUE_KIND_NORMAL }, taskQueueType }),
      timeoutMs,
    );
    return (response.pollers ?? []).length;
  };
  const workflow = await count(TASK_QUEUE_TYPE_WORKFLOW);
  const activity = await count(TASK_QUEUE_TYPE_ACTIVITY);
  return { workflow, activity };
}

export const EMPTY_READS_TO_SERVE = 2;

export interface RefusalOptions {
  readiness: Readiness;
  queue: string;
  otherPollers: () => Promise<PollerCounts>;
  fallbackMs?: number;
  recheckMs?: number;
  signals?: SignalSource;
  exit?: (code: number) => void;
  close?: () => Promise<void>;
  now?: () => number;
}

export function holdRefusal(options: RefusalOptions): Promise<{ refusedMs: number }> {
  const signals = options.signals ?? processSignals;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const now = options.now ?? Date.now;
  const fallbackMs = options.fallbackMs ?? REFUSAL_FALLBACK_MS;
  const recheckMs = options.recheckMs ?? REFUSAL_RECHECK_MS;
  const { readiness, queue } = options;
  return new Promise((resolve) => {
    const refusedAt = now();
    let timer: NodeJS.Timeout | undefined;
    let settled = false;
    const detach = () => {
      for (const signal of STOP_SIGNALS) signals.off(signal, onSignal);
    };
    function onSignal(signal: StopSignal | 'drain before the refusal') {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      detach();
      readiness.drain();
      log.info({ signal, queue }, 'readiness: stop signal during a refusal; exiting 0 without polling');
      void (options.close ?? (async () => undefined))()
        .catch(() => undefined)
        .finally(() => exit(0));
    }
    for (const signal of STOP_SIGNALS) signals.on(signal, onSignal);
    if (readiness.state === 'draining') {
      onSignal('drain before the refusal');
      return;
    }
    let emptyReads = 0;
    const read = async (phase: 'at refusal' | 'fallback'): Promise<PollerCounts | undefined> => {
      try {
        const pollers = await options.otherPollers();
        log.info({ queue, phase, ...pollers }, 'readiness: poller check');
        return pollers;
      } catch (err) {
        log.warn(
          { queue, phase, err: err instanceof Error ? err.message : String(err) },
          'readiness: could not read the queue\'s pollers; staying refused',
        );
        return undefined;
      }
    };
    const check = async () => {
      if (settled) return;
      const pollers = await read('fallback');
      if (settled) return;
      const empty = pollers !== undefined && pollers.workflow + pollers.activity === 0;
      emptyReads = empty ? emptyReads + 1 : 0;
      if (emptyReads < EMPTY_READS_TO_SERVE) {
        log.info({ queue, emptyReads, recheckMs }, 'readiness: staying refused');
        timer = setTimeout(() => void check(), recheckMs);
        return;
      }
      settled = true;
      detach();
      resolve({ refusedMs: now() - refusedAt });
    };
    void read('at refusal');
    timer = setTimeout(() => void check(), fallbackMs);
  });
}

export function announceDecision(decision: StartDecision, send: typeof sendHealthPing = sendHealthPing): void {
  const ping = (summary: string) => void send('run-shape', { ok: false, summary }).catch(() => undefined);
  if (decision.action === 'refuse') {
    log.error({ rule: decision.rule, reason: decision.reason }, 'readiness: refusing to serve; no worker polls');
    ping(`replay gate: refusing to serve: ${decision.reason}`);
    return;
  }
  if (decision.alert) {
    log.error({ rule: decision.rule, reason: decision.reason }, 'readiness: serving without proof');
    ping(decision.alert);
  }
  if (decision.warn) log.warn({ rule: decision.rule, reason: decision.reason }, decision.warn);
}

export interface ServeOrRefuse<W extends PollingWorker> {
  decision: StartDecision;
  refusal: RefusalOptions;
  startWorkers: () => Promise<W[]>;
  send?: typeof sendHealthPing;
}

export async function serveOrRefuse<W extends PollingWorker>(input: ServeOrRefuse<W>): Promise<{ workers: W[]; refusedMs?: number }> {
  const { decision, refusal } = input;
  const send = input.send ?? sendHealthPing;
  announceDecision(decision, send);
  let refusedMs: number | undefined;
  if (decision.action === 'refuse') {
    refusal.readiness.refuse();
    ({ refusedMs } = await holdRefusal(refusal));
    const minutes = Math.round(refusedMs / 60_000);
    const reason = `refused for ${minutes} min with no other worker on ${refusal.queue}; serving anyway: ${decision.reason}`;
    log.error({ rule: decision.rule, refusedMs, queue: refusal.queue }, 'readiness: refusal fallback; serving the refused code');
    void send('run-shape', { ok: false, summary: `replay gate: ${reason}` }).catch(() => undefined);
  }
  if (refusal.readiness.state === 'draining') {
    log.info({ queue: refusal.queue }, 'readiness: stop signal before the workers started; exiting 0 without polling');
    await (refusal.close ?? (async () => undefined))().catch(() => undefined);
    (refusal.exit ?? ((code: number) => process.exit(code)))(0);
    return new Promise<never>(() => undefined);
  }
  const workers = await input.startWorkers();
  refusal.readiness.serve(workers, refusedMs !== undefined);
  return { workers, ...(refusedMs !== undefined ? { refusedMs } : {}) };
}
