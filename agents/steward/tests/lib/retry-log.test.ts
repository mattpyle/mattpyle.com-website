import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MockActivityEnvironment } from '@temporalio/testing';
import type { Info } from '@temporalio/activity';
import { WAIT_ACTIVITY_TYPES } from '../../src/lib/long-retry.js';
import { retriedAttemptLog } from '../../src/lib/retry-log.js';

async function run(info: Partial<Info>): Promise<{ lines: unknown[][]; result: unknown }> {
  const lines: unknown[][] = [];
  const sink = { info: (...args: unknown[]) => void lines.push(args) };
  const env = new MockActivityEnvironment(info, { interceptors: [retriedAttemptLog(sink, async () => 2)] });
  const result = await env.run(async () => 'done');
  return { lines, result };
}

const RETRIED: Partial<Info> = {
  attempt: 2,
  activityType: 'fixWork',
  workflowExecution: { workflowId: 'fix-a-finding', runId: 'run-1' },
  heartbeatDetails: { part: 'agent', step: 'claude -p', memoryBytes: 3_000_000, oomKill: 1 },
};

test('a retried call activity logs one line, with the run and the last heartbeat', async () => {
  const { lines, result } = await run(RETRIED);
  assert.equal(result, 'done');
  assert.deepEqual(lines, [
    [
      {
        workflowId: 'fix-a-finding',
        runId: 'run-1',
        activityType: 'fixWork',
        attempt: 2,
        heartbeatDetails: RETRIED.heartbeatDetails,
        oomKill: 2,
      },
      'activity attempt retried',
    ],
  ]);
});

test('a first attempt logs nothing', async () => {
  const { lines, result } = await run({ ...RETRIED, attempt: 1 });
  assert.equal(result, 'done');
  assert.deepEqual(lines, []);
});

test('a retried wait activity logs nothing, because a retry is how it waits', async () => {
  assert.ok(WAIT_ACTIVITY_TYPES.size > 0);
  for (const activityType of WAIT_ACTIVITY_TYPES) {
    const { lines, result } = await run({ ...RETRIED, activityType, attempt: 40 });
    assert.equal(result, 'done', activityType);
    assert.deepEqual(lines, [], activityType);
  }
});
