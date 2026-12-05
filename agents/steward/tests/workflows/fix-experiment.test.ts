import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationFailure, Context } from '@temporalio/activity';
import { WorkflowFailedError } from '@temporalio/client';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { QUEUE_FIX_EXPERIMENT } from '../../src/config.js';
import type { FixExperimentInput, FixExperimentResult } from '../../src/activities/fix-experiment.js';
import { bounded, createTestEnv } from '../helpers/test-env.js';
import { workflowBundle } from '../helpers/workflow-bundle.js';

/**
 * `fixExperimentWorkflow`'s retry rule (STW-753): a failure the activity raises
 * itself is non-retryable and ends the run at once; any other failure, such as
 * a lost worker, is retried, three attempts in all. The workflow ID reaches the
 * activity, which names the branch after it.
 */

const WORKFLOW_ID = 'fix-experiment/mattpyle-com/a-key/2026-12-05T091200Z';
const INPUT = { repo: 'mattpyle/argus', site: 'mattpyle-com', key: 'a-key' };

let env: TestWorkflowEnvironment;

beforeEach(async () => {
  env = await createTestEnv();
});

afterEach(async () => {
  await env?.teardown();
});

async function runWith(runFixExperiment: (input: FixExperimentInput) => Promise<FixExperimentResult>) {
  // One queue serves the workflow and the activity: the activity's queue is the one the workflow names.
  const worker = await Worker.create({
    connection: env.nativeConnection,
    taskQueue: QUEUE_FIX_EXPERIMENT,
    workflowBundle: await workflowBundle(),
    activities: { runFixExperiment },
  });
  return worker.runUntil(
    bounded(
      env.client.workflow
        .execute('fixExperimentWorkflow', { taskQueue: QUEUE_FIX_EXPERIMENT, workflowId: WORKFLOW_ID, args: [INPUT] })
        .then(
          (result) => ({ result: result as FixExperimentResult, error: undefined }),
          (error: unknown) => ({ result: undefined, error }),
        ),
    ),
  );
}

const PR = { prUrl: 'https://github.com/o/r/pull/1', reused: false } as FixExperimentResult;

test('a lost attempt is retried, and the third attempt is the last', async () => {
  const attempts: number[] = [];
  const inputs: FixExperimentInput[] = [];
  const { result } = await runWith(async (input) => {
    attempts.push(Context.current().info.attempt);
    inputs.push(input);
    if (Context.current().info.attempt < 3) throw new Error('the worker went away');
    return PR;
  });
  assert.equal(result?.prUrl, PR.prUrl);
  assert.deepEqual(attempts, [1, 2, 3]);
  assert.deepEqual(inputs[0], { ...INPUT, workflowId: WORKFLOW_ID });
});

test('a failure the activity raises itself ends the run after one attempt', async () => {
  const attempts: number[] = [];
  const { error } = await runWith(async () => {
    attempts.push(Context.current().info.attempt);
    throw ApplicationFailure.create({ type: 'ChecksFailed', message: 'npm test failed after the change', nonRetryable: true });
  });
  assert.deepEqual(attempts, [1]);
  assert.ok(error instanceof WorkflowFailedError);
  const cause = (error.cause as { cause?: unknown })?.cause;
  assert.ok(cause instanceof ApplicationFailure);
  assert.equal(cause.type, 'ChecksFailed');
  assert.match(cause.message, /npm test failed after the change/);
});
