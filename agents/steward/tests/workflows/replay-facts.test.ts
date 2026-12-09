import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Client } from '@temporalio/client';
import { defaultPayloadConverter } from '@temporalio/common';
import type proto from '@temporalio/proto';
import { Worker } from '@temporalio/worker';
import { DeterminismViolationError } from '@temporalio/workflow';
import { bounded, createLocalEnv } from '../helpers/test-env.js';

type History = proto.temporal.api.history.v1.IHistory;

const QUEUE = 'replay-facts';
const childRecorded = fileURLToPath(new URL('../fixtures/workflows/replay-fact-child-recorded.ts', import.meta.url));
const childQueue = fileURLToPath(new URL('../fixtures/workflows/replay-fact-child-queue.ts', import.meta.url));
const childType = fileURLToPath(new URL('../fixtures/workflows/replay-fact-child-type.ts', import.meta.url));
const childId = fileURLToPath(new URL('../fixtures/workflows/replay-fact-child-id.ts', import.meta.url));
const memoRecorded = fileURLToPath(new URL('../fixtures/workflows/replay-fact-memo-recorded.ts', import.meta.url));
const memoValue = fileURLToPath(new URL('../fixtures/workflows/replay-fact-memo-value.ts', import.meta.url));
const memoRemoved = fileURLToPath(new URL('../fixtures/workflows/replay-fact-memo-removed.ts', import.meta.url));
const timerRecorded = fileURLToPath(new URL('../fixtures/workflows/replay-fact-timer-recorded.ts', import.meta.url));
const timerCancelled = fileURLToPath(new URL('../fixtures/workflows/replay-fact-timer-cancelled.ts', import.meta.url));
const timerRunning = fileURLToPath(new URL('../fixtures/workflows/replay-fact-timer-running.ts', import.meta.url));

function isDeterminismError(err: unknown): boolean {
  if (err instanceof DeterminismViolationError) return true;
  const named = err as { name?: unknown; message?: unknown };
  return named?.name === 'DeterminismViolationError' || /TMPRL1100|[Nn]ondeterminism/.test(String(named?.message ?? ''));
}

async function rejectsAsNondeterministic(workflowsPath: string, history: History, workflowId: string): Promise<void> {
  await assert.rejects(Worker.runReplayHistory({ workflowsPath }, history, workflowId), (err: unknown) => {
    assert.ok(isDeterminismError(err), `the replay fails as nondeterministic, not for another reason: ${String((err as Error)?.message ?? err)}`);
    return true;
  });
}

async function record(workflowsPath: string, workflowType: string, workflowId: string, signalAfterPark = false): Promise<History> {
  const env = await createLocalEnv();
  try {
    const client = new Client({ connection: env.connection, namespace: env.namespace });
    const worker = await Worker.create({
      connection: env.nativeConnection,
      namespace: env.namespace,
      workflowsPath,
      taskQueue: QUEUE,
      activities: { after: async () => undefined },
    });
    return await worker.runUntil(
      bounded(
        (async () => {
          const handle = await client.workflow.start(workflowType, { workflowId, taskQueue: QUEUE });
          if (signalAfterPark) {
            for (let i = 0; i < 200; i++) {
              const history = await handle.fetchHistory();
              if (history.events?.some((e) => e.workflowTaskCompletedEventAttributes)) break;
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
            await new Promise((resolve) => setTimeout(resolve, 500));
            await handle.signal('go');
          }
          await handle.result();
          return await handle.fetchHistory();
        })(),
      ),
    );
  } finally {
    await env.teardown();
  }
}

test('a child start is matched on its workflow ID and type, not its task queue', { timeout: 120_000 }, async () => {
  const history = await record(childRecorded, 'childFact', 'replay-fact-child');
  const started = history.events?.find((e) => e.startChildWorkflowExecutionInitiatedEventAttributes)?.startChildWorkflowExecutionInitiatedEventAttributes;
  assert.equal(started?.taskQueue?.name, QUEUE, 'the history records the child start on the first task queue');
  assert.equal(started?.workflowType?.name, 'factChild');
  await Worker.runReplayHistory({ workflowsPath: childQueue }, history, 'replay-fact-child');
  await rejectsAsNondeterministic(childType, history, 'replay-fact-child');
  await rejectsAsNondeterministic(childId, history, 'replay-fact-child');
});

test("a memo's value is not compared on replay, and removing the memo upsert is", { timeout: 120_000 }, async () => {
  const history = await record(memoRecorded, 'memoFact', 'replay-fact-memo');
  const modified = history.events?.find((e) => e.workflowPropertiesModifiedEventAttributes)?.workflowPropertiesModifiedEventAttributes;
  const payload = modified?.upsertedMemo?.fields?.probe;
  assert.ok(payload, 'the history records the memo upsert');
  assert.equal(defaultPayloadConverter.fromPayload(payload), 'x');
  await Worker.runReplayHistory({ workflowsPath: memoValue }, history, 'replay-fact-memo');
  await rejectsAsNondeterministic(memoRemoved, history, 'replay-fact-memo');
});

test('a timer started at a wait and cancelled by the signal in the next task replays green; the same timer left running does not', { timeout: 120_000 }, async () => {
  const history = await record(timerRecorded, 'timerFact', 'replay-fact-timer', true);
  const events = history.events ?? [];
  assert.ok(!events.some((e) => e.timerStartedEventAttributes), 'the recorded history holds no timer');
  const signalAt = events.findIndex((e) => e.workflowExecutionSignaledEventAttributes);
  const scheduledAt = events.findIndex((e) => e.activityTaskScheduledEventAttributes);
  const parkedAt = events.findIndex((e) => e.workflowTaskCompletedEventAttributes);
  assert.ok(parkedAt >= 0 && parkedAt < signalAt, 'the run parked in a workflow task before the signal');
  assert.ok(signalAt >= 0 && signalAt < scheduledAt, 'the history holds a command event after the signal');
  await Worker.runReplayHistory({ workflowsPath: timerCancelled }, history, 'replay-fact-timer');
  await rejectsAsNondeterministic(timerRunning, history, 'replay-fact-timer');
});
