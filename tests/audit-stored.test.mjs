import assert from 'node:assert/strict';
import test from 'node:test';
import { ActivityNotFoundError } from '@temporalio/client';
import { register } from 'tsx/esm/api';

register();
const { readActivityResult } = await import('../src/lib/audit-stored.ts');

const ID = 'audit:https://example.org:2026-12-09T10';
const NOW = Date.parse('2026-12-09T18:00:00.000Z');

function clientWhoseResult(result, deadlines = []) {
  return async () => ({
    withDeadline: async (deadline, fn) => {
      deadlines.push(deadline);
      return fn();
    },
    activity: { getHandle: (id) => ({ result: () => result(id) }) },
  });
}

test('an old pointer whose result Temporal has dropped reads as no report, marked expired, not as a failure', async () => {
  const stored = await readActivityResult(
    ID,
    clientWhoseResult(async () => {
      throw new ActivityNotFoundError('activity not found');
    }),
  );
  assert.deepEqual(stored, { audit: null, readFailure: null, expired: true });
});

test('an old pointer whose result is still held reads it back under the client deadline', async () => {
  const deadlines = [];
  const report = { target: { origin: 'https://example.org' } };
  const stored = await readActivityResult(
    ID,
    clientWhoseResult(async (id) => {
      assert.equal(id, ID);
      return report;
    }, deadlines),
    () => NOW,
  );
  assert.deepEqual(stored, { audit: report, readFailure: null });
  assert.deepEqual(deadlines, [new Date(NOW + 5_000)]);
});

test('any other failure to read an old pointer is a read failure, so the log names it', async () => {
  const stored = await readActivityResult(
    ID,
    clientWhoseResult(async () => {
      throw new Error('14 UNAVAILABLE');
    }),
  );
  assert.deepEqual(stored, { audit: null, readFailure: '14 UNAVAILABLE' });
});
