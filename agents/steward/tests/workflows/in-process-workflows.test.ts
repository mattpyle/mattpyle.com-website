import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { WorkflowFailedError } from '@temporalio/client';
import { Worker, bundleWorkflowCode, type WorkerOptions, type WorkflowBundle } from '@temporalio/worker';
import { bounded, createLocalEnv } from '../helpers/test-env.js';

const STUB = fileURLToPath(new URL('../fixtures/workflows/in-process-stub.ts', import.meta.url));

let env: TestWorkflowEnvironment;
let bundle: WorkflowBundle;

before(async () => {
  [env, bundle] = await Promise.all([createLocalEnv(), bundleWorkflowCode({ workflowsPath: STUB })]);
});

after(async () => {
  await env?.teardown();
});

const createWorker = (taskQueue: string, options: Partial<WorkerOptions> = {}) =>
  Worker.create({ connection: env.nativeConnection, workflowBundle: bundle, taskQueue, ...options });

const lineOf = (file: string, text: string) => fs.readFileSync(file, 'utf8').split('\n').findIndex((line) => line.includes(text)) + 1;

test('a default worker runs in process with a 5-second limit, and a loop past a worker\'s limit fails with TMPRL1101', async () => {
  const byDefault = await createWorker('default-limit');
  await byDefault.runUntil(bounded(Promise.resolve()));
  assert.equal(byDefault.options.debugMode, true);
  assert.equal(byDefault.options.isolateExecutionTimeoutMs, 5_000);

  const shortLimit = { isolateExecutionTimeout: '500ms' } as Partial<WorkerOptions>;
  const worker = await createWorker('spin', shortLimit);
  assert.equal(worker.options.debugMode, true);
  const message = await worker.runUntil(
    bounded(
      (async () => {
        const handle = await env.client.workflow.start('spinWorkflow', { taskQueue: 'spin', workflowId: 'spin' });
        for (;;) {
          const { events } = await handle.fetchHistory();
          const failed = events?.find((event) => event.workflowTaskFailedEventAttributes);
          if (failed) {
            await handle.terminate();
            return failed.workflowTaskFailedEventAttributes?.failure?.message ?? '';
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      })(),
    ),
  );
  assert.match(message, /TMPRL1101/);
});

test('an assertion that fails while an in-process worker runs names its own line, and a workflow error names its source line', async () => {
  const worker = await createWorker('stack');
  assert.equal(worker.options.debugMode, true);
  const [assertion, failure] = await worker.runUntil(
    bounded(
      (async () => {
        const workflow = env.client.workflow.execute('failWorkflow', { taskQueue: 'stack', workflowId: 'stack' });
        const failed = await workflow.then(() => undefined, (err: unknown) => err);
        try {
          assert.equal(1, 2, 'the line of this assertion');
        } catch (err) {
          return [err as Error, failed];
        }
        return assert.fail('unreachable');
      })(),
    ),
  );
  const self = fileURLToPath(import.meta.url);
  assert.ok(failure instanceof WorkflowFailedError);
  assert.match(assertion.stack ?? '', new RegExp(`in-process-workflows\\.test\\.ts:${lineOf(self, "'the line of this assertion'")}:`));
  assert.match(failure.cause?.stack ?? '', new RegExp(`in-process-stub\\.ts:${lineOf(STUB, 'failed on purpose')}:`));
});
