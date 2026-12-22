import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { LAUNCH_BESIDE_A_SPARE, SPARE_SERVER_ENV, onLaunchBesideSpare, sparesOn, withSpare } from '../helpers/spare-server.js';

function servers(failing: readonly number[] = []) {
  const started: number[] = [];
  const stopped: number[] = [];
  const start = async () => {
    const id = started.length + 1;
    started.push(id);
    if (failing.includes(id)) throw new Error(`server ${id} did not start`);
    return { id, teardown: async () => void stopped.push(id) };
  };
  return { started, stopped, start };
}

test('a file that asks once starts one server, and from the second call one spare waits', async () => {
  const { started, start } = servers();
  const { next } = withSpare(start);
  assert.equal((await next()).id, 1);
  assert.deepEqual(started, [1]);
  assert.equal((await next()).id, 2);
  assert.deepEqual(started, [1, 2, 3]);
  assert.equal((await next()).id, 3);
  assert.deepEqual(started, [1, 2, 3, 4]);
});

test('stop() stops the spare nobody took, leaves the servers that were handed over, and starts no more', async () => {
  const { started, stopped, start } = servers();
  const { next, stop } = withSpare(start);
  await next();
  await next();
  await stop();
  assert.deepEqual(stopped, [3]);
  await next();
  assert.deepEqual(started, [1, 2, 3, 4]);
  await stop();
  assert.deepEqual(stopped, [3]);
});

test('a spare that fails to start fails the test that takes it, and no other', async () => {
  const { start } = servers([3]);
  const { next, stop } = withSpare(start);
  await next();
  await next();
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(next(), /server 3 did not start/);
  assert.equal((await next()).id, 4);
  await stop();
});

test('a spare that fails and that nobody takes does not fail the file', async () => {
  const { stopped, start } = servers([3]);
  const { next, stop } = withSpare(start);
  await next();
  await next();
  await stop();
  assert.deepEqual(stopped, []);
});

test('spares are on in a local test file only: not in CI, not outside a test, not when turned off', () => {
  const local = { NODE_TEST_CONTEXT: 'child-v8' };
  assert.equal(sparesOn(local), true);
  assert.equal(sparesOn({ ...local, CI: 'true' }), false);
  assert.equal(sparesOn({}), false);
  assert.equal(sparesOn({ ...local, [SPARE_SERVER_ENV]: '0' }), false);
});

test('a file that launches processes starts no spare', async () => {
  const { started, start } = servers();
  const pool = withSpare(start, () => false);
  await pool.next();
  await pool.next();
  await pool.next();
  assert.deepEqual(started, [1, 2, 3]);
  assert.equal(pool.started(), false);
});

test('a process launched after a spare started is reported, and one launched before is not', async () => {
  const { start } = servers();
  const { next, stop, started } = withSpare(start, () => true);
  const reported: string[] = [];
  const stopWatching = onLaunchBesideSpare(started, (err) => reported.push(err.message));
  try {
    await next();
    await promisify(execFile)(process.execPath, ['--version']);
    assert.deepEqual(reported, []);
    await next();
    await promisify(execFile)(process.execPath, ['--version']);
    assert.deepEqual(reported, [LAUNCH_BESIDE_A_SPARE]);
  } finally {
    stopWatching();
    await stop();
  }
});
