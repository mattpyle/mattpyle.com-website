import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runClaude, type ClaudeRunOptions } from '../../src/lib/claude-runner.js';

const STUB = fileURLToPath(new URL('../helpers/claude-interrupt-stub.mjs', import.meta.url));
const LONG_GRACE_MS = 15_000;

function run(mode: string, overrides: Partial<ClaudeRunOptions> = {}, graceMs = LONG_GRACE_MS) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-interrupt-'));
  const asked = path.join(dir, 'asked');
  const seen = { interrupts: 0, kills: 0 };
  const controller = new AbortController();
  const started = Date.now();
  const options: ClaudeRunOptions = {
    command: process.execPath,
    argv: [STUB, mode, asked],
    cwd: os.tmpdir(),
    env: process.env,
    signal: controller.signal,
    timeoutMs: 1_000,
    stallMs: 20_000,
    onKill: async () => {
      seen.kills += 1;
    },
    interrupt: {
      graceMs,
      send: async () => {
        seen.interrupts += 1;
        fs.writeFileSync(asked, '');
      },
    },
    ...overrides,
  };
  const outcome = runClaude(options).then((result) => ({ ...result, took: Date.now() - started }));
  return { outcome, seen, controller, options };
}

for (const [limit, mode, overrides, flags] of [
  ['time limit', 'busy-answers', {}, [true, false]],
  ['silence limit', 'answers', { timeoutMs: 20_000, stallMs: 1_000 }, [false, true]],
  ['silence limit with only heartbeats arriving', 'heartbeats', { timeoutMs: 8_000, stallMs: 1_000 }, [false, true]],
] as const) {
  test(`at the ${limit} the agent is interrupted first, its cost is kept, and it is killed as soon as its result arrives`, { timeout: 30_000 }, async () => {
    const { outcome, seen } = run(mode, overrides);
    const ended = await outcome;
    assert.deepEqual([ended.timedOut, ended.stalled], flags);
    assert.equal(ended.state.costUsd, 0.25);
    assert.deepEqual(seen, { interrupts: 1, kills: 1 });
    assert.ok(ended.took < LONG_GRACE_MS, `the kill did not wait for the grace: ${ended.took} ms`);
  });
}

test('an agent that exits on the interrupt with no result still gets the step that follows a kill', { timeout: 30_000 }, async () => {
  const { outcome, seen } = run('exits');
  const ended = await outcome;
  assert.equal(ended.timedOut, true);
  assert.equal(ended.state.costUsd, null);
  assert.deepEqual(seen, { interrupts: 1, kills: 1 });
});

test('an agent that ignores the interrupt is killed when the grace ends', { timeout: 30_000 }, async () => {
  const { outcome, seen } = run('deaf', {}, 500);
  const ended = await outcome;
  assert.equal(ended.timedOut, true);
  assert.notEqual(ended.exitCode, 0);
  assert.deepEqual(seen, { interrupts: 1, kills: 1 });
  assert.ok(ended.took >= 1_500, `it had the grace: ${ended.took} ms`);
});

test('a cancellation during the grace kills at once', { timeout: 30_000 }, async () => {
  const controller = new AbortController();
  const { outcome, seen } = run('deaf', {
    signal: controller.signal,
    interrupt: {
      graceMs: LONG_GRACE_MS,
      send: async () => {
        setTimeout(() => controller.abort(), 100);
      },
    },
  });
  const ended = await outcome;
  assert.deepEqual([ended.cancelled, ended.timedOut], [true, true]);
  assert.equal(seen.kills, 1);
  assert.ok(ended.took < LONG_GRACE_MS, `${ended.took} ms`);
});

test('a cancellation before any limit sends no interrupt', { timeout: 30_000 }, async () => {
  const { outcome, seen, controller } = run('deaf', { timeoutMs: 20_000 });
  setTimeout(() => controller.abort(), 500);
  const ended = await outcome;
  assert.equal(ended.cancelled, true);
  assert.deepEqual(seen, { interrupts: 0, kills: 1 });
});

test('an interrupt that cannot be sent kills at once', { timeout: 30_000 }, async () => {
  const { outcome, seen } = run('deaf', { interrupt: { graceMs: LONG_GRACE_MS, send: () => Promise.reject(new Error('sudo refused')) } });
  const ended = await outcome;
  assert.equal(seen.kills, 1);
  assert.ok(ended.took < LONG_GRACE_MS, `${ended.took} ms`);
});
