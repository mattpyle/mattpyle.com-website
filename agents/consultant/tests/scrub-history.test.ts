import assert from 'node:assert/strict';
import { test } from 'node:test';
import proto from '@temporalio/proto';
import { historyFromJSON, historyToJSON } from '@temporalio/common/proto-utils';
import { scrubHistory } from '../scripts/scrub-history.js';

const STICKY_ID = '0123456789abcdef0123456789abcdef';

test('scrubHistory removes an identity, a sticky queue host and a stack trace from a fetched history, and keeps a failure message', () => {
  const history = proto.temporal.api.history.v1.History.fromObject({
    events: [
      {
        eventType: 'EVENT_TYPE_WORKFLOW_TASK_FAILED',
        workflowTaskFailedEventAttributes: {
          identity: '1@planted-host',
          failure: { message: 'kept', stackTrace: 'at planted (planted.js:1:1)' },
        },
      },
      {
        eventType: 'EVENT_TYPE_WORKFLOW_TASK_SCHEDULED',
        workflowTaskScheduledEventAttributes: {
          taskQueue: { name: `1@planted-host-${STICKY_ID}`, kind: 'TASK_QUEUE_KIND_STICKY' },
        },
      },
    ],
  });

  assert.equal(scrubHistory(history), 3);

  const [failed, scheduled] = historyFromJSON(JSON.parse(historyToJSON(history))).events!;
  assert.equal(failed.workflowTaskFailedEventAttributes!.identity, 'consultant-fixture');
  assert.equal(failed.workflowTaskFailedEventAttributes!.failure!.message, 'kept');
  assert.ok(!failed.workflowTaskFailedEventAttributes!.failure!.stackTrace);
  assert.equal(scheduled.workflowTaskScheduledEventAttributes!.taskQueue!.name, `consultant-fixture-${STICKY_ID}`);
});
