import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scrubHistory } from '../../scripts/scrub-history.js';

const STICKY_ID = '0123456789abcdef0123456789abcdef';

test('scrubHistory removes an identity, a sticky queue host and a stack trace, and keeps a failure message', () => {
  const history = {
    identity: '1@planted-host',
    taskQueue: { name: `1@planted-host-${STICKY_ID}`, kind: 'TASK_QUEUE_KIND_STICKY' },
    failure: { message: 'kept', stackTrace: 'at planted (planted.js:1:1)' },
  };

  assert.equal(scrubHistory(history), 3);

  assert.deepEqual(history, {
    identity: 'steward-fixture',
    taskQueue: { name: `steward-fixture-${STICKY_ID}`, kind: 'TASK_QUEUE_KIND_STICKY' },
    failure: { message: 'kept' },
  });
});
