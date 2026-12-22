import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { Context } from '@temporalio/activity';
import { Client } from '@temporalio/client';
import proto from '@temporalio/proto';
import { bounded, createLocalEnv } from '../helpers/test-env.js';
import { lastAttemptMs } from '../helpers/run-events.js';
import { gate } from '../helpers/until.js';
import { runFindingChecks, type RunFindingChecksInput } from '../../src/activities/verify-finding.js';
import { DEFECT_KEY, ORIGIN } from '../helpers/finding-fixtures.js';

const QUEUE = 'check-heartbeat';
const workflowsPath = fileURLToPath(new URL('../helpers/check-heartbeat-stub.ts', import.meta.url));

let env: TestWorkflowEnvironment;
let client: Client;

beforeEach(async () => {
  env = await createLocalEnv();
  client = new Client({ connection: env.connection, namespace: env.namespace });
}, { timeout: 120_000 });

afterEach(async () => {
  await env?.teardown();
});

test('an attempt that stops heartbeating is retried after the heartbeat timeout, not the start-to-close timeout', async (t) => {
  const attempts: number[] = [];
  const dead = gate();
  const activities = {
    runFindingChecks: async (input: RunFindingChecksInput) => {
      const ctx = Context.current();
      attempts.push(ctx.info.attempt);
      if (ctx.info.attempt === 1) {
        ctx.heartbeat('running finding checks');
        await dead.pass();
        throw new Error('the first attempt was released at the end of the test');
      }
      return runFindingChecks(input, { fetch: (async () => new Response('<p>Home</p>', { status: 200 })) as typeof fetch });
    },
  };
  const worker = await Worker.create({ connection: env.nativeConnection, workflowsPath, activities, taskQueue: QUEUE });

  const started = Date.now();
  const { result, history } = await worker.runUntil(
    bounded(
      (async () => {
        try {
          const handle = await client.workflow.start('checkHeartbeatStub', {
            workflowId: 'check-heartbeat-retry',
            taskQueue: QUEUE,
            args: [{ key: DEFECT_KEY, checks: [{ url: `${ORIGIN}/`, kind: 'text', expect: { contains: 'Home' } }] }],
          });
          return { result: await handle.result(), history: await handle.fetchHistory() };
        } finally {
          dead.open();
        }
      })(),
    ),
  );
  const elapsedMs = Date.now() - started;

  t.diagnostic(`the second attempt took ${lastAttemptMs(history.events ?? [], 'runFindingChecks')} ms`);
  assert.equal(result.passed, true);
  assert.deepEqual(attempts, [1, 2]);
  const second = history.events?.find((event) => event.activityTaskStartedEventAttributes)?.activityTaskStartedEventAttributes;
  assert.equal(second?.attempt, 2, 'the attempt that completed is the second');
  assert.equal(
    second?.lastFailure?.timeoutFailureInfo?.timeoutType,
    proto.temporal.api.enums.v1.TimeoutType.TIMEOUT_TYPE_HEARTBEAT,
    'the first attempt ended on its heartbeat timeout',
  );
  assert.ok(elapsedMs < 30_000, `the retry came in ${elapsedMs} ms, well inside the five-minute start-to-close timeout`);
});
