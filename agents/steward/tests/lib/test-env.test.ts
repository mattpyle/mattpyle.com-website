import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { bundleWorkflowCode, Worker, type WorkflowBundle } from '@temporalio/worker';
import { bounded, canStillSkipTime, createLocalEnv, skipResult, useTestEnv } from '../helpers/test-env.js';
import { gate } from '../helpers/until.js';

const STUB = fileURLToPath(new URL('../fixtures/workflows/skip-time-stub.ts', import.meta.url));

let env: TestWorkflowEnvironment;
let bundle: WorkflowBundle;

before(async () => {
  bundle = await bundleWorkflowCode({ workflowsPath: STUB });
});

useTestEnv((started) => {
  env = started;
});

const start = (type: string) => env.client.workflow.start(type, { taskQueue: 'q', workflowId: type });

async function serving<T>(run: () => Promise<T>, held: () => Promise<void> = async () => {}): Promise<T> {
  const worker = await Worker.create({ connection: env.nativeConnection, workflowBundle: bundle, taskQueue: 'q', activities: { held } });
  return worker.runUntil(bounded(run()));
}

test('a server whose runs all ended can still skip time', async () => {
  assert.equal(await serving(async () => skipResult(env, start('waitsAnHour'))), 'done');

  assert.equal(await canStillSkipTime(env), true);
});

test('a run left open with a timer means the server is not used again', async () => {
  await serving(async () => (await start('waitsTenMinutes')).describe());

  assert.equal(await canStillSkipTime(env), false);
});

test('a run ended while its activity still ran means the server is not used again', async () => {
  const activity = gate();
  await serving(async () => {
    const handle = await start('holdsAnActivity');
    await activity.reached;
    await handle.terminate('ended early');
    activity.open();
  }, activity.pass);

  assert.equal(await canStillSkipTime(env), false);
});

test('a second result cannot skip time while the first still does', async () => {
  const first = gate();
  const waiting = skipResult(env, { result: first.pass });
  await first.reached;

  await assert.rejects(skipResult(env, { result: async () => 'never read' }), /one skipResult\(\) at a time/);

  first.open();
  await waiting;
});

test('a real server refuses to skip time', async (t) => {
  const real = await createLocalEnv();
  t.after(() => real.teardown());

  await assert.rejects(skipResult(real, { result: async () => 'never read' }), /cannot skip time/);
});
