import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WORKER_BOUND_MS, bounded } from '../helpers/test-env.js';
import { gate } from '../helpers/until.js';

test('a gate holds a mock until the test opens it', async () => {
  const held = gate();
  let passed = false;
  const mock = held.pass().then(() => (passed = true));
  await held.reached;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(passed, false);
  held.open();
  await mock;
});

test('a test body that fails with a gate still closed ends at once, with its own error', async () => {
  const held = gate();
  const activity = held.pass();
  const runUntil = async (body: Promise<void>) => {
    try {
      await body;
    } finally {
      await activity;
    }
  };
  const started = Date.now();
  await assert.rejects(runUntil(bounded(Promise.reject(new Error('an assertion failed')))), /an assertion failed/);
  assert.ok(Date.now() - started < WORKER_BOUND_MS / 10, 'it did not wait for the bound');
});
