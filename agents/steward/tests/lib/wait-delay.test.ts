import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitIsBounded, waitRetryDelayMs, type WaitKind } from '../../src/lib/wait-delay.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MERGE_BOUND = 30 * DAY;
const DEPLOY_BOUND = DAY;

function attemptTimes(kind: WaitKind, scheduleToCloseTimeoutMs: number, spanMs: number): number[] {
  const schedule = { scheduledTimestampMs: 0, scheduleToCloseTimeoutMs };
  const times: number[] = [];
  for (let at = 0; at <= spanMs; at += waitRetryDelayMs(kind, schedule, at)) times.push(at);
  return times;
}

function gaps(times: number[]): number[] {
  return times.slice(1).map((at, i) => at - times[i]);
}

test('the merge wait attempts every 5 minutes in its first hour', () => {
  const firstHour = attemptTimes('merge', MERGE_BOUND, HOUR);
  assert.deepEqual(firstHour.map((at) => at / MINUTE), [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60]);
});

test('after its first hour the merge wait attempts every 30 minutes, and never further apart', () => {
  const times = attemptTimes('merge', MERGE_BOUND, 12 * HOUR);
  const later = gaps(times.filter((at) => at >= HOUR));
  assert.ok(later.length > 0);
  assert.ok(later.every((gap) => gap === 30 * MINUTE), `gaps ${later.map((g) => g / MINUTE).join(', ')}`);
  assert.ok(gaps(times).every((gap) => gap <= 30 * MINUTE));
});

test('over 12 hours the merge wait makes 35 attempts, where a fixed 5 minutes made 145', () => {
  const times = attemptTimes('merge', MERGE_BOUND, 12 * HOUR);
  assert.ok(times.length <= 35, `${times.length} attempts`);
  assert.equal(times.length, 35);
});

test('the deploy wait attempts every 2 minutes in its first hour, then every 30 minutes', () => {
  const times = attemptTimes('deploy', DEPLOY_BOUND, DEPLOY_BOUND);
  const firstHour = gaps(times.filter((at) => at <= HOUR));
  assert.ok(firstHour.every((gap) => gap === 2 * MINUTE));
  assert.equal(times.filter((at) => at <= HOUR).length, 31);
  assert.ok(gaps(times.filter((at) => at >= HOUR)).every((gap) => gap === 30 * MINUTE));
  assert.equal(times.length, 77);
});

test('a wait with no bound of its own attempts once an hour from its first attempt', () => {
  for (const kind of ['merge', 'deploy'] as const) {
    for (const unbounded of [0, 10 * 365 * DAY]) {
      const times = attemptTimes(kind, unbounded, 12 * HOUR);
      assert.ok(gaps(times).every((gap) => gap === HOUR), `${kind} with ${unbounded} ms`);
      assert.equal(times.length, 13);
    }
  }
});

test('a schedule-to-close bound of 30 days or less is bounded, and none or a longer one is not', () => {
  assert.equal(waitIsBounded({ scheduleToCloseTimeoutMs: MERGE_BOUND }), true);
  assert.equal(waitIsBounded({ scheduleToCloseTimeoutMs: DEPLOY_BOUND }), true);
  assert.equal(waitIsBounded({ scheduleToCloseTimeoutMs: 0 }), false);
  assert.equal(waitIsBounded({ scheduleToCloseTimeoutMs: MERGE_BOUND + 1 }), false);
});

test('the first hour counts from the schedule, so a wait pending for hours backs off at once', () => {
  const schedule = { scheduledTimestampMs: 1_000_000, scheduleToCloseTimeoutMs: MERGE_BOUND };
  assert.equal(waitRetryDelayMs('merge', schedule, 1_000_000 + 59 * MINUTE), 5 * MINUTE);
  assert.equal(waitRetryDelayMs('merge', schedule, 1_000_000 + 11 * HOUR), 30 * MINUTE);
});
