import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Client } from '@temporalio/client';
import { bundleWorkflowCode, Worker } from '@temporalio/worker';
import { ApplicationFailure } from '@temporalio/activity';
import { patchedAnswerSinks, reportPatchedAnswers } from '../../src/lib/patch-use.js';
import { bounded, createLocalEnv } from '../helpers/test-env.js';
import { quietRun, untilEvent } from '../helpers/run-events.js';

const v1 = fileURLToPath(new URL('../fixtures/workflows/patch-probe-v1.ts', import.meta.url));
const v2 = fileURLToPath(new URL('../fixtures/workflows/patch-probe-v2.ts', import.meta.url));
const QUEUE = 'patch-probe';

async function recordOnV1() {
  const env = await createLocalEnv();
  try {
    const client = new Client({ connection: env.connection, namespace: env.namespace });
    const worker = await Worker.create({
      connection: env.nativeConnection,
      workflowsPath: v1,
      taskQueue: QUEUE,
      activities: {
        first: async () => {
          throw ApplicationFailure.nonRetryable('first fails', 'Probe');
        },
        marked: async () => undefined,
        newBranch: async () => undefined,
      },
    });
    return await worker.runUntil(
      bounded(
        (async () => {
          const handle = await client.workflow.start('patchProbe', { workflowId: 'patch-probe', taskQueue: QUEUE });
          await untilEvent(handle, 'the failed activity', (events) => events.some((e) => e.activityTaskFailedEventAttributes));
          await quietRun(handle);
          await handle.signal('go');
          assert.equal(await handle.result(), 'done');
          return await handle.fetchHistory();
        })(),
      ),
    );
  } finally {
    await env.teardown();
  }
}

test('patched() answers false on replay at a site that ran before its marker was recorded', { timeout: 120_000 }, async () => {
  const history = await recordOnV1();
  const markers = history.events?.filter((e) => e.markerRecordedEventAttributes) ?? [];
  assert.equal(markers.length, 1, 'the marker is recorded once, after the signal');
  const failedAt = Number(history.events?.find((e) => e.activityTaskFailedEventAttributes)?.eventId);
  const markedAt = Number(markers[0].eventId);
  const signalAt = Number(history.events?.find((e) => e.workflowExecutionSignaledEventAttributes)?.eventId);
  assert.ok(failedAt < signalAt && signalAt < markedAt, 'the catch ran in a task before the marker');
  const answers: [string, boolean][] = [];
  await Worker.runReplayHistory(
    {
      workflowBundle: await bundleWorkflowCode({ workflowsPath: v2, webpackConfigHook: reportPatchedAnswers }),
      sinks: patchedAnswerSinks((_runId, id, value) => answers.push([id, value])),
    },
    history,
    'patch-probe',
  );
  assert.deepEqual(answers, [['probe-marker', false], ['probe-marker', true]], 'the replay check reads each answer');
});

test('the probe can fail: a new command at that site, unguarded, breaks the replay', { timeout: 120_000 }, async () => {
  const history = await recordOnV1();
  const unguarded = fileURLToPath(new URL('../fixtures/workflows/patch-probe-unguarded.ts', import.meta.url));
  await assert.rejects(Worker.runReplayHistory({ workflowsPath: unguarded }, history, 'patch-probe'), /TMPRL1100|[Nn]ondeterminism/);
});
