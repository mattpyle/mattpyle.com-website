import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker, bundleWorkflowCode, type WorkflowBundle } from '@temporalio/worker';
import { bounded, createLocalEnv } from '../helpers/test-env.js';
import { REFUSAL_WAIT_MS, serveOrRefuse } from '../helpers/refusal.js';
import { untilTrue } from '../helpers/until.js';
import { clientSource, replayOpenRuns, runReplayGateAtStart } from '../../src/lib/replay-gate.js';
import {
  Readiness,
  decideStart,
  gateCounts,
  queuePollers,
} from '../../src/lib/readiness.js';
import type { sendHealthPing } from '../../src/lib/health-ping.js';

const parkedPath = fileURLToPath(new URL('../fixtures/workflows/replay-gate-parked-stub.ts', import.meta.url));
const incompatiblePath = fileURLToPath(new URL('../fixtures/workflows/replay-gate-incompatible-stub.ts', import.meta.url));
const QUEUE = 'steward-audit';

let env: TestWorkflowEnvironment;
let bundle: WorkflowBundle;

before(async () => {
  env = await createLocalEnv();
  bundle = await bundleWorkflowCode({ workflowsPath: parkedPath });
});

after(async () => {
  await env.teardown();
});

test('the real list and fetch find a parked run and replay it clean', { timeout: 55_000 }, async () => {
  const worker = await Worker.create({
    connection: env.nativeConnection,
    workflowBundle: bundle,
    taskQueue: QUEUE,
    maxCachedWorkflows: 0,
  });
  const handle = await worker.runUntil(
    bounded(
      (async () => {
        const started = await env.client.workflow.start('auditSiteWorkflow', {
          taskQueue: QUEUE,
          workflowId: 'replay-gate-parked',
        });
        for (;;) {
          const history = await started.fetchHistory();
          if ((history.events?.length ?? 0) >= 5) return started;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      })(),
    ),
  );
  assert.equal(handle.workflowId, 'replay-gate-parked');

  let report = await replayOpenRuns({ source: clientSource(env.client), bundle, queues: [QUEUE] });
  for (let attempt = 0; report.listed === 0 && attempt < 50; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    report = await replayOpenRuns({ source: clientSource(env.client), bundle, queues: [QUEUE] });
  }
  assert.equal(report.outcome, 'verified');
  assert.equal(report.listed, 1);
  assert.equal(report.checked, 1);
  assert.deepEqual(report.failures, []);
  assert.deepEqual(report.unverified, []);
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('enforce refuses an incompatible bundle, starts no poller while the old worker polls, and exits 0 on SIGTERM', { timeout: 55_000 }, async () => {
  const incompatible = await bundleWorkflowCode({ workflowsPath: incompatiblePath });
  const oldWorker = await Worker.create({
    connection: env.nativeConnection,
    workflowBundle: bundle,
    taskQueue: QUEUE,
    maxCachedWorkflows: 0,
  });
  await oldWorker.runUntil(
    bounded(
      (async () => {
        const started = await env.client.workflow.start('auditSiteWorkflow', {
          taskQueue: QUEUE,
          workflowId: 'replay-gate-parked-enforce',
        });
        for (;;) {
          const history = await started.fetchHistory();
          if ((history.events?.length ?? 0) >= 5) break;
          await sleep(100);
        }

        const pings: string[] = [];
        const send: typeof sendHealthPing = async (signal, shape) => {
          pings.push(shape.summary ?? '');
          return { signal, ok: shape.ok, sent: true };
        };
        let gate = await runReplayGateAtStart({ source: clientSource(env.client), bundle: incompatible, queues: [QUEUE], env: {}, send });
        for (let attempt = 0; gate.status === 'ran' && gate.report.checked === 0 && attempt < 50; attempt++) {
          await sleep(200);
          gate = await runReplayGateAtStart({ source: clientSource(env.client), bundle: incompatible, queues: [QUEUE], env: {}, send });
        }
        assert.equal(gate.status, 'ran');
        const decision = decideStart({ mode: 'enforce', hold: { set: false }, bundleFallback: false, gate });
        assert.equal(decision.action, 'refuse');
        assert.equal(decision.rule, 'new-failure');

        const readiness = new Readiness('enforce');
        readiness.record(decision, gateCounts(gate), 'sha');
        const signals = new EventEmitter();
        const exits: number[] = [];
        let startedWorkers = 0;
        const pollerAnswers: boolean[] = [];
        void serveOrRefuse({
          decision,
          refusal: {
            readiness,
            queue: QUEUE,
            otherPollers: async () => {
              const pollers = await queuePollers(env.nativeConnection.workflowService, env.namespace ?? 'default', QUEUE);
              pollerAnswers.push(pollers.workflow + pollers.activity > 0);
              return pollers;
            },
            fallbackMs: 200,
            recheckMs: 200,
            signals,
            exit: (code) => exits.push(code),
          },
          startWorkers: async () => {
            startedWorkers++;
            return [];
          },
          send,
        });
        await untilTrue(() => pollerAnswers.length >= 3, 'a third poller answer, which needs a recheck', REFUSAL_WAIT_MS);
        await untilTrue(() => pings.some((summary) => summary.startsWith('replay gate: refusing to serve:')), 'the refusing ping', REFUSAL_WAIT_MS);
        assert.ok(pollerAnswers.every(Boolean));
        assert.equal(startedWorkers, 0);
        assert.equal(readiness.state, 'refused');
        assert.equal(readiness.answer().status, 503);

        signals.emit('SIGTERM', 'SIGTERM');
        await untilTrue(() => exits.length > 0, 'the exit', REFUSAL_WAIT_MS);
        assert.deepEqual(exits, [0]);
        assert.equal(startedWorkers, 0);
        assert.equal(readiness.state, 'draining');
      })(),
    ),
  );
});
