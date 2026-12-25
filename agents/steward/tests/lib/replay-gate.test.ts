import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { bundleWorkflowCode } from '@temporalio/worker';
import { workflowBundle } from '../helpers/workflow-bundle.js';
import { localWorkerQueues } from '../../src/config.js';
import { hostedRegistry, publicRegistry } from '../../src/hosted-registry.js';
import {
  announceReplayGate,
  debugModeSet,
  formatReplayReport,
  lastClosedTask,
  replayOpenRuns,
  runReplayGateAtStart,
  type ListedRun,
  type ReplayGateReport,
  type ReplayGateSource,
} from '../../src/lib/replay-gate.js';
import {
  DEFAULT_REPLAY_QUEUES,
  PUBLIC_REPLAY_QUEUES,
  replayCheckExitCode,
} from '../../src/lib/replay-check.js';

const historyPath = fileURLToPath(new URL('../fixtures/histories/stage3-audit-site-fanout.json', import.meta.url));
const spinPath = fileURLToPath(new URL('../fixtures/workflows/replay-gate-spin-stub.ts', import.meta.url));
const stubPath = fileURLToPath(new URL('../fixtures/workflows/replay-gate-stub.ts', import.meta.url));
const QUEUES = ['steward-audit'];

const recorded = async () => JSON.parse(await fs.readFile(historyPath, 'utf8')) as { events: Record<string, unknown>[] };

const run = (id: string, extra: Partial<ListedRun> = {}): ListedRun => ({
  workflowId: id,
  runId: `run-${id}`,
  workflowType: 'auditSiteWorkflow',
  historyLength: 100,
  ...extra,
});

function source(runs: ListedRun[], fetch: (run: ListedRun) => Promise<unknown>): ReplayGateSource {
  return {
    async *list() {
      for (const each of runs) yield each;
    },
    fetchHistory: (ref) => fetch(runs.find((each) => each.runId === ref.runId)!),
  };
}

async function stubBundle() {
  return bundleWorkflowCode({ workflowsPath: stubPath });
}

test('a clean bundle reports no failure for a recorded running history', { timeout: 120_000 }, async () => {
  const history = await recorded();
  const report = await replayOpenRuns({
    source: source([run('a')], async () => history),
    bundle: await workflowBundle(),
    queues: QUEUES,
  });
  assert.equal(report.outcome, 'verified');
  assert.equal(report.checked, 1);
  assert.deepEqual(report.failures, []);
  assert.deepEqual(report.unverified, []);
});

test('a bundle that adds a command reports the run with its ids, type and error', { timeout: 120_000 }, async () => {
  const history = await recorded();
  const report = await replayOpenRuns({
    source: source([run('a')], async () => history),
    bundle: await stubBundle(),
    queues: QUEUES,
  });
  assert.equal(report.outcome, 'verified');
  assert.equal(report.failures.length, 1);
  assert.equal(report.failures[0]!.workflowId, 'a');
  assert.equal(report.failures[0]!.runId, 'run-a');
  assert.equal(report.failures[0]!.workflowType, 'auditSiteWorkflow');
  assert.match(report.failures[0]!.error, /TMPRL1100|Nondeterminism/i);
});

test('an undefined history and a failed fetch are unverified while the other runs are still checked', { timeout: 120_000 }, async () => {
  const history = await recorded();
  const runs = [run('missing'), run('broken'), run('good')];
  const report = await replayOpenRuns({
    source: source(runs, async (each) => {
      if (each.workflowId === 'missing') return undefined;
      if (each.workflowId === 'broken') throw new Error('deadline exceeded');
      return history;
    }),
    bundle: await workflowBundle(),
    queues: QUEUES,
  });
  assert.equal(report.outcome, 'verified');
  assert.equal(report.checked, 1);
  assert.deepEqual(report.unverified.map((each) => each.workflowId).sort(), ['broken', 'missing']);
  assert.match(report.unverified.find((each) => each.workflowId === 'broken')!.reason, /deadline exceeded/);
  assert.deepEqual(report.failures, []);
});

test('a run whose last closed task failed is reported as already failing and sends no alert', { timeout: 120_000 }, async () => {
  const history = await recorded();
  const failedTail = {
    events: [
      ...history.events,
      {
        eventId: String(history.events.length + 1),
        eventType: 'EVENT_TYPE_WORKFLOW_TASK_FAILED',
        workflowTaskFailedEventAttributes: { cause: 'WORKFLOW_TASK_FAILED_CAUSE_NON_DETERMINISTIC_ERROR' },
      },
    ],
  };
  const report = await replayOpenRuns({
    source: source([run('stuck')], async () => failedTail),
    bundle: await stubBundle(),
    queues: QUEUES,
  });
  assert.deepEqual(report.failures, []);
  assert.equal(report.stillFailing.length, 1);
  assert.equal(report.stillFailing[0]!.cause, 'WORKFLOW_TASK_FAILED_CAUSE_NON_DETERMINISTIC_ERROR');
  const sent: unknown[] = [];
  announceReplayGate(report, QUEUES, async (...args) => {
    sent.push(args);
    return { signal: 'run-shape', ok: false, sent: true };
  });
  assert.deepEqual(sent, []);
});

test('lastClosedTask reads the last event that closes a workflow task', () => {
  const events = (...types: Array<number | string>) => ({ events: types.map((eventType) => ({ eventType })) });
  assert.equal(lastClosedTask(events(7, 5, 6)).failed, false);
  assert.equal(lastClosedTask(events(7, 5, 6, 9)).failed, true);
  assert.equal(lastClosedTask(events(9, 7)).failed, false);
  assert.equal(lastClosedTask(events(9, 8)).failed, true);
  assert.equal(lastClosedTask(events(7, 5, 6, 8)).failed, false);
  assert.equal(lastClosedTask(events(9, 5, 6, 8, 5, 6, 8)).failed, true);
  assert.equal(lastClosedTask(events('EVENT_TYPE_WORKFLOW_TASK_FAILED')).failed, true);
  assert.equal(lastClosedTask({ events: [] }).failed, false);
});

test('only a new failure sends the alert, and its body names the gate and the run', () => {
  const base: ReplayGateReport = {
    outcome: 'verified',
    listed: 1,
    checked: 1,
    failures: [],
    stillFailing: [],
    fixedByBundle: [],
    unverified: [],
    ms: 5,
  };
  const calls: Array<{ signal: string; ok: boolean; summary: string }> = [];
  const send = async (signal: string, shape: { ok: boolean; summary: string }) => {
    calls.push({ signal, ...shape });
    return { signal: 'run-shape' as const, ok: shape.ok, sent: true };
  };
  announceReplayGate({ ...base, outcome: 'could-not-verify', reason: 'the list call failed' }, QUEUES, send);
  announceReplayGate({ ...base, unverified: [{ workflowId: 'u', runId: 'r', workflowType: 't', reason: 'x' }] }, QUEUES, send);
  assert.equal(calls.length, 0);
  announceReplayGate(
    { ...base, failures: [{ workflowId: 'w1', runId: 'r1', workflowType: 't', error: 'boom' }] },
    QUEUES,
    send,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.signal, 'run-shape');
  assert.equal(calls[0]!.ok, false);
  assert.match(calls[0]!.summary, /^replay gate:/);
  assert.match(calls[0]!.summary, /w1\/r1/);
});

test('a list call that hangs ends as could-not-verify within its bound', { timeout: 120_000 }, async () => {
  const hung: ReplayGateSource = {
    list: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => undefined) }) }),
    fetchHistory: async () => undefined,
  };
  const report = await replayOpenRuns({
    source: hung,
    bundle: await workflowBundle(),
    queues: QUEUES,
    bounds: { callMs: 40, totalMs: 5_000 },
  });
  assert.equal(report.outcome, 'could-not-verify');
  assert.match(report.reason ?? '', /list call/);
});

test('the total cap ends a hung fetch as could-not-verify and names nothing as checked', { timeout: 120_000 }, async () => {
  const report = await replayOpenRuns({
    source: source([run('slow')], () => new Promise(() => undefined)),
    bundle: await workflowBundle(),
    queues: QUEUES,
    bounds: { totalMs: 60, callMs: 5_000 },
  });
  assert.equal(report.outcome, 'could-not-verify');
  assert.match(report.reason ?? '', /cap/);
  assert.equal(report.checked, 0);
});

test('a run over the event bound is unverified without being fetched, and every other run is checked however many there are @slow', { timeout: 120_000 }, async () => {
  const history = await recorded();
  const fetched: string[] = [];
  const others = Array.from({ length: 501 }, (_, i) => run(`run-${i}`));
  const runs = [run('huge', { historyLength: 60_000 }), ...others];
  const report = await replayOpenRuns({
    source: source(runs, async (each) => {
      fetched.push(each.workflowId);
      return history;
    }),
    bundle: await workflowBundle(),
    queues: QUEUES,
  });
  assert.equal(report.outcome, 'verified');
  assert.deepEqual(report.unverified.map((each) => each.workflowId), ['huge']);
  assert.match(report.unverified[0]!.reason, /too large/);
  assert.equal(fetched.includes('huge'), false);
  assert.equal(report.checked, others.length);
});

test('the report names the run the replay was on when it stopped, and the exit codes keep the outcomes apart', () => {
  const report: ReplayGateReport = {
    outcome: 'could-not-verify',
    reason: 'the check passed its 120 s cap',
    listed: 2,
    checked: 0,
    failures: [],
    stillFailing: [],
    fixedByBundle: [],
    unverified: [],
    replaying: { workflowId: 'w', runId: 'r', workflowType: 't' },
    ms: 1,
  };
  assert.match(formatReplayReport(report, QUEUES).join('\n'), /replaying when the check stopped: w \(run r, t\)/);
  assert.equal(replayCheckExitCode(report), 2);
  assert.equal(replayCheckExitCode({ ...report, outcome: 'verified' }), 0);
  assert.equal(
    replayCheckExitCode({ ...report, outcome: 'verified', failures: [{ workflowId: 'w', runId: 'r', workflowType: 't', error: 'e' }] }),
    1,
  );
});

test('the verb checks every queue that runs workflows, and --public checks the public worker\'s', () => {
  const carrying = (entries: readonly { taskQueue: string; carriesWorkflows: boolean }[]) =>
    entries.filter((entry) => entry.carriesWorkflows).map((entry) => entry.taskQueue);
  assert.deepEqual([...DEFAULT_REPLAY_QUEUES], [...carrying(hostedRegistry()), ...localWorkerQueues(true)]);
  assert.deepEqual([...PUBLIC_REPLAY_QUEUES], carrying(publicRegistry()));
});

test('workflow code that never returns control fails its replay inside the cap', { timeout: 90_000 }, async () => {
  const history = await recorded();
  const started = Date.now();
  const report = await replayOpenRuns({
    source: source([run('spin')], async () => history),
    bundle: await bundleWorkflowCode({ workflowsPath: spinPath }),
    queues: QUEUES,
    bounds: { totalMs: 60_000 },
  });
  assert.ok(Date.now() - started < 60_000);
  assert.ok(report.failures.length === 1 || report.outcome === 'could-not-verify');
});

test('the environment switch skips the gate and lists nothing', async () => {
  let listed = false;
  const result = await runReplayGateAtStart({
    source: {
      list: () => {
        listed = true;
        return (async function* () {})();
      },
      fetchHistory: async () => undefined,
    },
    bundle: await workflowBundle(),
    queues: QUEUES,
    env: { STEWARD_REPLAY_GATE: 'off' },
  });
  assert.deepEqual(result, { status: 'skipped' });
  assert.equal(listed, false);
});

test('a check that throws is logged and the start goes on', async () => {
  const result = await runReplayGateAtStart({
    source: source([], async () => undefined),
    bundle: { code: '' },
    queues: QUEUES,
    env: {},
    run: async () => {
      throw new Error('unexpected');
    },
  });
  assert.deepEqual(result, { status: 'errored', error: 'unexpected' });
});

test('TEMPORAL_DEBUG makes the gate refuse to replay and report could-not-verify', async () => {
  let listed = false;
  const report = await replayOpenRuns({
    source: {
      list: () => {
        listed = true;
        return (async function* () {})();
      },
      fetchHistory: async () => undefined,
    },
    bundle: await workflowBundle(),
    queues: QUEUES,
    env: { TEMPORAL_DEBUG: 'true' },
  });
  assert.equal(report.outcome, 'could-not-verify');
  assert.match(report.reason ?? '', /TEMPORAL_DEBUG/);
  assert.equal(listed, false);
  assert.equal(debugModeSet({ TEMPORAL_DEBUG: '1' }), true);
  assert.equal(debugModeSet({ TEMPORAL_DEBUG: 'false' }), false);
  assert.equal(debugModeSet({}), false);
});
