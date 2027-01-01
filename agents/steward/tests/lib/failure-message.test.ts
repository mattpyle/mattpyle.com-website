import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deepestMessage, describeFailure } from '../../src/lib/failure-message.js';

const wrapped = (message: string, cause?: unknown) => new Error(message, { cause });

test('the deepest message that says something is the one reported', () => {
  const err = wrapped('Child Workflow execution failed', wrapped('Activity task failed', wrapped('GitHub refused the token')));
  assert.equal(describeFailure(err), 'GitHub refused the token');
  assert.equal(describeFailure(wrapped('the write failed', wrapped('Activity task failed'))), 'the write failed');
});

test('a failure that says nothing useful still reports something', () => {
  const err = wrapped('Activity task failed');
  assert.equal(deepestMessage(err), '');
  assert.equal(describeFailure(err), 'Activity task failed');
  assert.equal(describeFailure('a thrown string'), 'a thrown string');
});
