import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import proto from '@temporalio/proto';
import { Worker } from '@temporalio/worker';
import { workflowBundle } from '../helpers/workflow-bundle.js';
import { fixtureWorkflowId } from '../helpers/fixture-workflow-ids.js';

const FIXTURE = 'finding-pr-closed-before-dispatch.bin';
const MERGE_COMPLETED = 46;
const MERGE_SCHEDULED = 44;
const LAST_KEPT = 49;
const E = proto.temporal.api.enums.v1.EventType;
type Event = proto.temporal.api.history.v1.IHistoryEvent;
const asId = (n: number) => n as unknown as NonNullable<Event['eventId']>;

async function actionPathAnsweredRed(next: 'awaitFixPrMerge' | 'closeConflictingFixPr'): Promise<proto.temporal.api.history.v1.History> {
  const history = proto.temporal.api.history.v1.History.decode(
    await fs.readFile(fileURLToPath(new URL(`../fixtures/histories/${FIXTURE}`, import.meta.url))),
  );
  const events = (history.events ?? []).filter((e) => Number(e.eventId) <= LAST_KEPT);
  const completed = events.find((e) => Number(e.eventId) === MERGE_COMPLETED)!;
  const scheduled = events.find((e) => Number(e.eventId) === MERGE_SCHEDULED)!;
  assert.equal(completed.eventType, E.EVENT_TYPE_ACTIVITY_TASK_COMPLETED);
  assert.equal(scheduled.activityTaskScheduledEventAttributes?.activityType?.name, 'awaitFixPrMerge');
  const payload = completed.activityTaskCompletedEventAttributes!.result!.payloads![0]!;
  const original = JSON.parse(Buffer.from(payload.data!).toString()) as { prUrl: string };
  payload.data = Buffer.from(
    JSON.stringify({ prUrl: original.prUrl, state: 'red', mergeSha: null, at: null, headSha: 'r1', checks: ['Site tests & astro check'] }),
  );
  const attrs = scheduled.activityTaskScheduledEventAttributes!;
  const following: Event = {
    ...scheduled,
    eventId: asId(LAST_KEPT + 1),
    activityTaskScheduledEventAttributes: {
      ...attrs,
      activityId: String(Number(attrs.activityId) + 1),
      activityType: { name: next },
      workflowTaskCompletedEventId: asId(LAST_KEPT),
    },
  };
  return proto.temporal.api.history.v1.History.create({ events: [...events, following] });
}

test('red on the Action path, with no child, closes nothing and waits again', { timeout: 120_000 }, async () => {
  await Worker.runReplayHistory({ workflowBundle: await workflowBundle() }, await actionPathAnsweredRed('awaitFixPrMerge'), fixtureWorkflowId(FIXTURE));
});

test('control: the same red history fails when the next command is a close', { timeout: 120_000 }, async () => {
  await assert.rejects(
    Worker.runReplayHistory({ workflowBundle: await workflowBundle() }, await actionPathAnsweredRed('closeConflictingFixPr'), fixtureWorkflowId(FIXTURE)),
    /TMPRL1100|[Nn]ondeterminis|DeterminismViolation/,
  );
});
