import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { sendHealthPing } from '../../src/lib/health-ping.js';
import { replayGateMode, type ReplayGateReport, type ReplayGateResult } from '../../src/lib/replay-gate.js';
import {
  COMMIT_SHA_ENV,
  READINESS_HOLD_ENV,
  Readiness,
  TASK_QUEUE_TYPE_ACTIVITY,
  TASK_QUEUE_TYPE_WORKFLOW,
  announceDecision,
  drainOnStop,
  decideStart,
  gateCounts,
  queuePollers,
  readinessHold,
  startReadinessListener,
  type HoldState,
  type PollingWorker,
  type StartDecision,
  type StartRule,
  type TaskQueueDescriber,
} from '../../src/lib/readiness.js';
import { REFUSAL_WAIT_MS, holdRefusal, serveOrRefuse, untilServed } from '../helpers/refusal.js';
import { untilTrue } from '../helpers/until.js';

const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);
const RUN = { workflowId: 'wf-1', runId: 'run-1', workflowType: 'findingWorkflow' };

function report(overrides: Partial<ReplayGateReport> = {}): ReplayGateReport {
  return {
    outcome: 'verified',
    listed: 3,
    checked: 3,
    failures: [],
    stillFailing: [],
    fixedByBundle: [],
    unverified: [],
    ms: 10,
    ...overrides,
  };
}

const ran = (overrides: Partial<ReplayGateReport> = {}): ReplayGateResult => ({ status: 'ran', report: report(overrides) });

interface Row {
  name: string;
  hold?: HoldState;
  bundleFallback?: boolean;
  gate: ReplayGateResult;
  rule: StartRule;
  report: 'serve' | 'refuse';
  enforce: 'serve' | 'refuse';
  off: 'serve' | 'refuse';
  enforceAlert?: boolean;
  enforceWarn?: boolean;
}

const HELD: HoldState = { set: true, matches: true, reason: 'held' };
const NEW_FAILURE = { failures: [{ ...RUN, error: 'TMPRL1100' }] };

const ROWS: Row[] = [
  { name: 'the hold for this commit', hold: HELD, gate: ran(), rule: 'hold', report: 'refuse', enforce: 'refuse', off: 'serve' },
  { name: 'the missing-bundle fallback', bundleFallback: true, gate: ran(), rule: 'missing-bundle', report: 'serve', enforce: 'refuse', off: 'serve' },
  { name: 'a new failure', gate: ran(NEW_FAILURE), rule: 'new-failure', report: 'serve', enforce: 'refuse', off: 'serve' },
  {
    name: 'a new failure found before the cap',
    gate: ran({ ...NEW_FAILURE, outcome: 'could-not-verify', reason: 'cap' }),
    rule: 'new-failure',
    report: 'serve',
    enforce: 'refuse',
    off: 'serve',
  },
  { name: 'a check that threw', gate: { status: 'errored', error: 'boom' }, rule: 'errored', report: 'serve', enforce: 'serve', off: 'serve', enforceAlert: true },
  {
    name: 'could not verify',
    gate: ran({ outcome: 'could-not-verify', reason: 'listing failed' }),
    rule: 'could-not-verify',
    report: 'serve',
    enforce: 'serve',
    off: 'serve',
    enforceAlert: true,
  },
  {
    name: 'a run still failing',
    gate: ran({ stillFailing: [{ ...RUN, cause: 'NON_DETERMINISTIC' }] }),
    rule: 'still-failing',
    report: 'serve',
    enforce: 'serve',
    off: 'serve',
    enforceWarn: true,
  },
  {
    name: 'an unverified run',
    gate: ran({ unverified: [{ ...RUN, reason: 'too large' }] }),
    rule: 'unverified',
    report: 'serve',
    enforce: 'serve',
    off: 'serve',
    enforceWarn: true,
  },
  { name: 'fixed by this bundle', gate: ran({ fixedByBundle: [{ ...RUN, cause: 'x' }] }), rule: 'verified', report: 'serve', enforce: 'serve', off: 'serve' },
  { name: 'verified', gate: ran(), rule: 'verified', report: 'serve', enforce: 'serve', off: 'serve' },
];

test('each gate outcome and mode serves or refuses as the outcome table says', () => {
  for (const row of ROWS) {
    for (const mode of ['report', 'enforce', 'off'] as const) {
      const gate: ReplayGateResult = mode === 'off' ? { status: 'skipped' } : row.gate;
      const decision = decideStart({ mode, hold: row.hold ?? { set: false }, bundleFallback: row.bundleFallback ?? false, gate });
      assert.equal(decision.action, row[mode], `${row.name} in ${mode}`);
      if (mode === 'off') {
        assert.equal(decision.rule, 'off', `${row.name} in off`);
        continue;
      }
      assert.equal(decision.rule, row.rule, `${row.name} in ${mode}`);
      const alerts = mode === 'enforce' && row.enforceAlert === true;
      const warns = mode === 'enforce' && row.enforceWarn === true;
      assert.equal(decision.alert !== undefined, alerts, `${row.name} in ${mode}: alert`);
      assert.equal(decision.warn !== undefined, warns, `${row.name} in ${mode}: warn`);
    }
  }
});

test('the mode defaults to report, and an unknown value runs as report, never enforce', () => {
  assert.deepEqual(replayGateMode({}), { mode: 'report' });
  assert.deepEqual(replayGateMode({ STEWARD_REPLAY_GATE: ' Enforce ' }), { mode: 'enforce' });
  assert.deepEqual(replayGateMode({ STEWARD_REPLAY_GATE: 'off' }), { mode: 'off' });
  assert.deepEqual(replayGateMode({ STEWARD_REPLAY_GATE: 'enforced' }), { mode: 'report', unknown: 'enforced' });
});

test('the hold acts only on full-SHA equality with this deployment\'s commit', () => {
  assert.deepEqual(readinessHold({}), { set: false });
  const matches = (env: Record<string, string>) => {
    const hold = readinessHold(env);
    return hold.set && hold.matches;
  };
  assert.equal(matches({ [READINESS_HOLD_ENV]: SHA, [COMMIT_SHA_ENV]: SHA }), true);
  assert.equal(matches({ [READINESS_HOLD_ENV]: SHA, [COMMIT_SHA_ENV]: OTHER_SHA }), false);
  assert.equal(matches({ [READINESS_HOLD_ENV]: SHA }), false);
  assert.equal(matches({ [READINESS_HOLD_ENV]: SHA.slice(0, 7), [COMMIT_SHA_ENV]: SHA }), false);
  assert.deepEqual(readinessHold({ [READINESS_HOLD_ENV]: SHA.slice(0, 7), [COMMIT_SHA_ENV]: SHA.slice(0, 7) }), {
    set: true,
    matches: false,
    reason: `${READINESS_HOLD_ENV} is not a full 40-character lower-case commit SHA`,
  });
  assert.equal(matches({ [READINESS_HOLD_ENV]: SHA.toUpperCase(), [COMMIT_SHA_ENV]: SHA.toUpperCase() }), false);
});

function fakeWorker(state: string): PollingWorker & { state: string } {
  return {
    state,
    getState() {
      return this.state;
    },
  };
}

async function get(port: number): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`http://127.0.0.1:${port}/ready`);
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

test('without PORT there is no listener, and the line says why', async () => {
  const listener = await startReadinessListener({}, new Readiness('report'));
  assert.equal(listener.port, undefined);
  assert.match(listener.reason ?? '', /PORT is unset/);
  await listener.close();
});

test('the listener answers 503 until the gate serves and every worker runs, then 200', async () => {
  const readiness = new Readiness('report');
  const listener = await startReadinessListener({ PORT: '0' }, readiness, { hosts: ['127.0.0.1'] });
  try {
    assert.ok(listener.port && listener.port > 0);
    assert.equal((await get(listener.port)).status, 503);
    readiness.gating();
    assert.deepEqual((await get(listener.port)).body.state, 'gating');
    const gate = ran();
    const decision = decideStart({ mode: 'report', hold: { set: false }, bundleFallback: false, gate });
    readiness.record(decision, gateCounts(gate), 'f00d');
    const workers = [fakeWorker('INITIALIZED'), fakeWorker('INITIALIZED')];
    readiness.serve(workers);
    assert.equal((await get(listener.port)).status, 503);
    workers[0]!.state = 'RUNNING';
    assert.equal((await get(listener.port)).status, 503);
    workers[1]!.state = 'RUNNING';
    const ready = await get(listener.port);
    assert.equal(ready.status, 200);
    assert.equal(ready.body.state, 'ready');
    workers[1]!.state = 'STOPPING';
    assert.equal((await get(listener.port)).status, 503);
    workers[1]!.state = 'RUNNING';
    readiness.drain();
    assert.equal((await get(listener.port)).status, 503);
  } finally {
    await listener.close();
  }
});

test('a refusal answers 503 with state, mode, reason, counts and the bundle hash only', async () => {
  const readiness = new Readiness('enforce');
  const listener = await startReadinessListener({ PORT: '0' }, readiness, { hosts: ['127.0.0.1'] });
  try {
    const gate = ran(NEW_FAILURE);
    const decision = decideStart({ mode: 'enforce', hold: { set: false }, bundleFallback: false, gate });
    readiness.record(decision, gateCounts(gate), 'f00d');
    readiness.refuse();
    const answer = await get(listener.port!);
    assert.equal(answer.status, 503);
    assert.deepEqual(Object.keys(answer.body).sort(), ['bundleSha256', 'counts', 'mode', 'reason', 'state']);
    assert.equal(answer.body.state, 'refused');
    assert.equal(answer.body.mode, 'enforce');
    assert.equal((answer.body.counts as { failures: number }).failures, 1);
    assert.doesNotMatch(JSON.stringify(answer.body), /wf-1|run-1|TMPRL1100/);
    assert.equal(answer.body.reason, 'new-failure: a running run would fail on this bundle');

    const missing = decideStart({
      mode: 'enforce',
      hold: { set: false },
      bundleFallback: true,
      bundleReason: '/app/agents/steward/.workflow-bundles/default.js could not be read: ENOENT: no such file or directory',
      gate: ran(),
    });
    readiness.record(missing, gateCounts(ran()), 'f00d');
    const missingAnswer = await get(listener.port!);
    assert.equal(missingAnswer.body.reason, 'missing-bundle: the image has no readable workflow bundle file');
    assert.doesNotMatch(JSON.stringify(missingAnswer.body), /\/app|ENOENT/);
  } finally {
    await listener.close();
  }
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const untilIdle = () => new Promise((resolve) => setImmediate(() => setImmediate(resolve)));

function refusalHarness(polled: (call: number) => boolean | Promise<boolean>) {
  const readiness = new Readiness('enforce');
  const signals = new EventEmitter();
  const exits: number[] = [];
  let calls = 0;
  const pings: string[] = [];
  let startedWorkers = 0;
  const decision: StartDecision = { action: 'refuse', rule: 'new-failure', reason: '1 running run(s) would fail on this bundle' };
  readiness.record(decision, gateCounts(ran(NEW_FAILURE)), 'f00d');
  const result = serveOrRefuse({
    decision,
    refusal: {
      readiness,
      queue: 'steward-findings',
      otherPollers: async () => ((await polled(++calls)) ? { workflow: 1, activity: 0 } : { workflow: 0, activity: 0 }),
      fallbackMs: 100,
      recheckMs: 50,
      signals,
      exit: (code) => exits.push(code),
    },
    startWorkers: async () => {
      startedWorkers++;
      return [fakeWorker('RUNNING')];
    },
    send: async (signal, shape) => {
      pings.push(shape.summary ?? '');
      return { signal, ok: shape.ok, sent: true };
    },
  });
  return {
    readiness,
    signals,
    exits,
    pings,
    result,
    calls: () => calls,
    started: () => startedWorkers,
  };
}

test('a refusal answers 503, does not exit, stays refused while another worker polls, and serves after the fallback window', async () => {
  const harness = refusalHarness((call) => ![3, 5, 6].includes(call));
  await sleep(60);
  assert.equal(harness.readiness.state, 'refused');
  assert.equal(harness.readiness.answer().status, 503);
  assert.equal(harness.started(), 0);
  const { refusedMs } = await untilServed(harness.result);
  assert.equal(harness.calls(), 6);
  assert.ok((refusedMs ?? 0) >= 100);
  assert.equal(harness.started(), 1);
  assert.deepEqual(harness.exits, []);
  assert.equal(harness.readiness.answer().status, 200);
  assert.equal(harness.readiness.answer().body.reason, 'new-failure: refused, then served because no other worker polled the queue');
  assert.match(harness.pings[0] ?? '', /^replay gate: refusing to serve: /);
  assert.match(harness.pings[1] ?? '', /^replay gate: refused for \d+ min with no other worker on steward-findings; serving anyway: /);
});

test('one empty poller read followed by a listed poller keeps the container refused', async () => {
  const harness = refusalHarness((call) => call !== 2);
  await untilTrue(() => harness.calls() >= 5, 'a fifth poller check', REFUSAL_WAIT_MS);
  assert.equal(harness.started(), 0);
  assert.equal(harness.readiness.state, 'refused');
  harness.signals.emit('SIGTERM', 'SIGTERM');
  await sleep(20);
  assert.deepEqual(harness.exits, [0]);
});

test('after the fallback, a stop signal no longer exits the process: the refusal\'s handlers are gone', async () => {
  const harness = refusalHarness(() => false);
  await untilServed(harness.result);
  assert.equal(harness.signals.listenerCount('SIGTERM'), 0);
  assert.equal(harness.signals.listenerCount('SIGINT'), 0);
  harness.signals.emit('SIGTERM', 'SIGTERM');
  assert.deepEqual(harness.exits, []);
});

test('a failed poller check keeps the container refused', async () => {
  const harness = refusalHarness(async () => {
    throw new Error('describeTaskQueue failed');
  });
  await untilTrue(() => harness.calls() >= 3, 'a third poller check', REFUSAL_WAIT_MS);
  assert.equal(harness.started(), 0);
  assert.equal(harness.readiness.state, 'refused');
  harness.signals.emit('SIGTERM', 'SIGTERM');
  await sleep(20);
  assert.deepEqual(harness.exits, [0]);
});

test('a stop signal during a refusal exits 0, clears the fallback, and no worker is ever created', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const harness = refusalHarness(() => false);
  await untilIdle();
  harness.signals.emit('SIGTERM', 'SIGTERM');
  await untilIdle();
  for (let i = 0; i < 5; i++) {
    t.mock.timers.tick(100);
    await untilIdle();
  }
  assert.deepEqual(harness.exits, [0]);
  assert.equal(harness.calls(), 1);
  assert.equal(harness.started(), 0);
  assert.equal(harness.readiness.state, 'draining');
  assert.equal(harness.readiness.answer().status, 503);
});

test('a stop signal before the refusal exits 0 at once', async () => {
  const readiness = new Readiness('enforce');
  readiness.drain();
  const exits: number[] = [];
  void holdRefusal({
    readiness,
    queue: 'steward-findings',
    otherPollers: async () => ({ workflow: 0, activity: 0 }),
    fallbackMs: 50,
    signals: new EventEmitter(),
    exit: (code) => exits.push(code),
  });
  await sleep(100);
  assert.deepEqual(exits, [0]);
});

test('a stop signal during the start of a serving worker exits 0 and creates no worker', async () => {
  const readiness = new Readiness('report');
  const signals = new EventEmitter();
  const stop = drainOnStop(readiness, signals);
  signals.emit('SIGTERM', 'SIGTERM');
  stop();
  const exits: number[] = [];
  let startedWorkers = 0;
  void serveOrRefuse({
    decision: { action: 'serve', rule: 'verified', reason: 'verified' },
    refusal: { readiness, queue: 'steward-findings', otherPollers: async () => ({ workflow: 0, activity: 0 }), signals, exit: (code) => exits.push(code) },
    startWorkers: async () => {
      startedWorkers++;
      return [fakeWorker('RUNNING')];
    },
  });
  await sleep(50);
  assert.deepEqual(exits, [0]);
  assert.equal(startedWorkers, 0);
  assert.equal(readiness.answer().status, 503);
});

test('the poller check reads both task-queue types of the own queue, and any listed poller counts', async () => {
  const calls: number[] = [];
  const describer = (pollers: Record<number, unknown[]>): TaskQueueDescriber => ({
    describeTaskQueue: async (request) => {
      calls.push(request.taskQueueType);
      assert.equal(request.taskQueue.name, 'steward-findings');
      assert.equal(request.namespace, 'ns');
      return { pollers: pollers[request.taskQueueType] ?? [] };
    },
  });
  assert.deepEqual(await queuePollers(describer({}), 'ns', 'steward-findings'), { workflow: 0, activity: 0 });
  assert.deepEqual(calls, [TASK_QUEUE_TYPE_WORKFLOW, TASK_QUEUE_TYPE_ACTIVITY]);
  const listed = describer({ [TASK_QUEUE_TYPE_WORKFLOW]: [{ identity: 'a' }, { identity: 'b' }], [TASK_QUEUE_TYPE_ACTIVITY]: [{ identity: 'a' }] });
  assert.deepEqual(await queuePollers(listed, 'ns', 'steward-findings'), { workflow: 2, activity: 1 });
});

test('a hung describe call fails within its deadline', async () => {
  const hung: TaskQueueDescriber = { describeTaskQueue: () => new Promise(() => undefined) };
  await assert.rejects(queuePollers(hung, 'ns', 'steward-findings', 50), /longer than/);
});

test('only a refusal and rows 5 and 6 in enforce ping run-shape; rows 7 and 8 only warn', () => {
  const summaries: string[] = [];
  const send: typeof sendHealthPing = async (signal, shape) => {
    summaries.push(shape.summary ?? '');
    return { signal, ok: shape.ok, sent: true };
  };
  const decisionFor = (gate: ReplayGateResult) => decideStart({ mode: 'enforce', hold: { set: false }, bundleFallback: false, gate });
  announceDecision(decisionFor(ran(NEW_FAILURE)), send);
  announceDecision(decisionFor({ status: 'errored', error: 'boom' }), send);
  announceDecision(decisionFor(ran({ outcome: 'could-not-verify', reason: 'cap' })), send);
  announceDecision(decisionFor(ran({ stillFailing: [{ ...RUN, cause: 'x' }] })), send);
  announceDecision(decisionFor(ran({ unverified: [{ ...RUN, reason: 'too large' }] })), send);
  announceDecision(decisionFor(ran()), send);
  assert.equal(summaries.length, 3);
  assert.match(summaries[0]!, /^replay gate: refusing to serve: 1 running run\(s\) would fail/);
  assert.match(summaries[1]!, /^replay gate: serving without proof: the replay check threw: boom/);
  assert.match(summaries[2]!, /^replay gate: serving without proof: the replay check could not verify: cap/);
});

test('report mode sends no readiness ping for any outcome', () => {
  const summaries: string[] = [];
  const send: typeof sendHealthPing = async (signal, shape) => {
    summaries.push(shape.summary ?? '');
    return { signal, ok: shape.ok, sent: true };
  };
  for (const row of ROWS.filter((each) => each.rule !== 'hold')) {
    announceDecision(decideStart({ mode: 'report', hold: { set: false }, bundleFallback: row.bundleFallback ?? false, gate: row.gate }), send);
  }
  assert.deepEqual(summaries, []);
});
