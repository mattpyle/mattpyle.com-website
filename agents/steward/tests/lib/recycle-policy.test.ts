import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ActivityTracker,
  RECYCLE_IDLE_MS,
  shouldRecycle,
  trackActivityExecution,
} from '../../src/lib/recycle-policy.js';

const NOW = 1_800_000_000_000;

test('a worker that has run no browser activity never recycles', () => {
  const decision = shouldRecycle(
    { lastBrowserActivityAt: null, lastActivityFinishedAt: NOW - 60 * 60 * 1000, inFlight: 0 },
    NOW,
  );
  assert.equal(decision.recycle, false);
  assert.match(decision.reason, /no browser activity/);
});

test('a browser activity has run and the worker is idle: recycle', () => {
  const decision = shouldRecycle(
    {
      lastBrowserActivityAt: NOW - 20 * 60 * 1000,
      lastActivityFinishedAt: NOW - RECYCLE_IDLE_MS - 1000,
      inFlight: 0,
    },
    NOW,
  );
  assert.equal(decision.recycle, true);
  assert.match(decision.reason, /idle/);
});

test('an activity in flight is never interrupted, however long the worker has been up', () => {
  const decision = shouldRecycle(
    {
      lastBrowserActivityAt: NOW - 20 * 60 * 1000,
      lastActivityFinishedAt: NOW - 60 * 60 * 1000,
      inFlight: 1,
    },
    NOW,
  );
  assert.equal(decision.recycle, false);
  assert.match(decision.reason, /in flight/);
});

test('a browser activity that finished two minutes ago is inside the window: keep running', () => {
  const decision = shouldRecycle(
    {
      lastBrowserActivityAt: NOW - 20 * 60 * 1000,
      lastActivityFinishedAt: NOW - 2 * 60 * 1000,
      inFlight: 0,
    },
    NOW,
  );
  assert.equal(decision.recycle, false);
  assert.match(decision.reason, /120s ago/);
});

test('fast audits do not postpone a recycle the browser work has already earned', () => {
  const tracker = new ActivityTracker(() => NOW);
  tracker.start('auditRenderedPage');
  tracker.finish('auditRenderedPage');
  const state = {
    ...tracker.state(),
    lastBrowserActivityAt: NOW - 6 * 60 * 1000,
    lastActivityFinishedAt: NOW - 6 * 60 * 1000,
  };

  const decision = shouldRecycle(state, NOW);
  assert.equal(decision.recycle, true, 'the browser work has been idle six minutes: recycle');
  assert.match(decision.reason, /idle/);
});

test('a fast audit in flight still blocks the exit', () => {
  const tracker = new ActivityTracker(() => NOW);
  tracker.start('auditRenderedPage');
  tracker.finish('auditRenderedPage');
  tracker.start('auditSiteFast');

  const state = { ...tracker.state(), lastActivityFinishedAt: NOW - RECYCLE_IDLE_MS - 1000 };
  const decision = shouldRecycle(state, NOW);
  assert.equal(decision.recycle, false, 'the in-flight count is every kind of activity');
  assert.match(decision.reason, /in flight/);
});

test('the idle window is exclusive at its own edge, so a tick early never recycles', () => {
  const state = {
    lastBrowserActivityAt: NOW - 20 * 60 * 1000,
    lastActivityFinishedAt: NOW - RECYCLE_IDLE_MS,
    inFlight: 0,
  };
  assert.equal(shouldRecycle(state, NOW).recycle, true);
  assert.equal(shouldRecycle(state, NOW - 1).recycle, false);
});

test('the tracker records a browser activity, its end, and the in-flight count', async () => {
  let clock = NOW;
  const tracker = new ActivityTracker(() => clock);
  const interceptors = trackActivityExecution(tracker);

  assert.deepEqual(tracker.state(), {
    lastBrowserActivityAt: null,
    lastActivityFinishedAt: null,
    inFlight: 0,
  });

  const inbound = interceptors({ info: { activityType: 'auditRenderedPage' } } as never).inbound;
  assert.ok(inbound?.execute, 'the factory must install an inbound execute interceptor');

  let stateDuringExecution = tracker.state();
  const next = async () => {
    stateDuringExecution = tracker.state();
    clock = NOW + 5000;
    return 'the activity result';
  };
  const result = await inbound.execute({ args: [], headers: {} } as never, next as never);

  assert.equal(result, 'the activity result', 'the interceptor must return what the activity did');
  assert.equal(stateDuringExecution.inFlight, 1, 'in flight while the activity runs');
  assert.equal(stateDuringExecution.lastBrowserActivityAt, NOW, 'the browser activity is stamped');
  assert.deepEqual(tracker.state(), {
    lastBrowserActivityAt: NOW,
    lastActivityFinishedAt: NOW + 5000,
    inFlight: 0,
  });
});

test("the verifier's check run arms the policy: it launches the worker's Chromium for selector and js", async () => {
  const tracker = new ActivityTracker(() => NOW);
  const inbound = trackActivityExecution(tracker)({ info: { activityType: 'runFindingChecks' } } as never).inbound;
  await inbound!.execute!({ args: [], headers: {} } as never, (async () => 'rows') as never);
  assert.equal(tracker.state().lastBrowserActivityAt, NOW);
});

test('a failed activity still ends, so a crash cannot strand the worker in flight', async () => {
  const tracker = new ActivityTracker(() => NOW);
  const inbound = trackActivityExecution(tracker)({
    info: { activityType: 'auditRenderedPage' },
  } as never).inbound;

  await assert.rejects(
    inbound!.execute!({ args: [], headers: {} } as never, (async () => {
      throw new Error('chrome died');
    }) as never),
    /chrome died/,
  );
  const state = tracker.state();
  assert.equal(state.inFlight, 0, 'the finally must release the slot');
  assert.equal(state.lastActivityFinishedAt, NOW, 'a crashed render still left its memory behind');
});

test('a fast audit arms nothing and stamps nothing, in flight or finished', async () => {
  const tracker = new ActivityTracker(() => NOW);
  const inbound = trackActivityExecution(tracker)({
    info: { activityType: 'auditSiteFast' },
  } as never).inbound;

  let inFlightDuring = 0;
  await inbound!.execute!({ args: [], headers: {} } as never, (async () => {
    inFlightDuring = tracker.state().inFlight;
    return 'a report';
  }) as never);

  assert.equal(inFlightDuring, 1, 'it still holds a slot, so it cannot be exited out from under');
  assert.deepEqual(tracker.state(), {
    lastBrowserActivityAt: null,
    lastActivityFinishedAt: null,
    inFlight: 0,
  });
});

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');

test('the recycle is not wired into the local worker', async () => {
  const local = await fs.readFile(path.join(SRC, 'worker.ts'), 'utf8');
  assert.doesNotMatch(
    local,
    /recycle-policy/,
    'worker.ts is the local worker; a worker that exits mid-session is a surprise',
  );
});
