import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker, bundleWorkflowCode, type WorkflowBundle } from '@temporalio/worker';
import { bounded, createLocalEnv } from '../helpers/test-env.js';
import { clientSource, replayOpenRuns } from '../../src/lib/replay-gate.js';

const parkedPath = fileURLToPath(new URL('../fixtures/workflows/replay-gate-parked-stub.ts', import.meta.url));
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
