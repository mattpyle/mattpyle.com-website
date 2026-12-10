import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AUDIT_FAST_ACTIVITY_TYPE,
  AUDIT_FAST_HEARTBEAT_TIMEOUT_MS,
  AUDIT_FAST_TASK_QUEUE,
  HEARTBEAT_MS,
} from '@mattpyle/steward/agent-audit/deep-contract';
import {
  ActivityExecutionFailedError,
  ApplicationFailure,
  CancelledFailure,
  ServiceError,
  TerminatedFailure,
  TimeoutFailure,
} from '@temporalio/client';
import {
  ACTIVITY_BUDGET_MS,
  ACTIVITY_MARGIN_MS,
  BACKSTOP_MS,
  FALLBACK_MINIMUM_MS,
  FastAuditFailed,
  MAXIMUM_ATTEMPTS,
  SCHEDULE_TO_CLOSE_MS,
  SCHEDULE_TO_START_MS,
  START_TO_CLOSE_MS,
  createFastAuditRunner,
  withPath,
} from '../src/lib/mcp-fast-standalone.mjs';

const NOW = new Date('2026-09-04T17:42:11.000Z');

const HOUR_ID = 'audit:https://example.com:2026-09-04T17';

function auditFor(url, where) {
  return {
    schemaVersion: 2,
    tool: { name: 'steward-audit', version: '0.2.0' },
    target: { input: url, origin: 'https://example.com' },
    startedAt: '2026-09-04T17:42:11.000Z',
    finishedAt: '2026-09-04T17:42:15.000Z',
    durationMs: 4000,
    requests: 11,
    ranBy: where,
    categories: [],
    checks: [],
    notes: [],
  };
}

function alreadyStarted() {
  const err = new Error('Activity execution already started');
  err.name = 'ActivityExecutionAlreadyStartedError';
  return err;
}

const DEADLINE_EXCEEDED = 4;

function deadlineExceeded() {
  const grpc = Object.assign(new Error('4 DEADLINE_EXCEEDED: Deadline exceeded'), {
    code: DEADLINE_EXCEEDED,
    details: 'Deadline exceeded',
    metadata: {},
  });
  return new ServiceError('Failed to get activity result', { cause: grpc });
}

function closedWith(cause) {
  return new ActivityExecutionFailedError('Activity execution failed', cause, HOUR_ID, 'run-1');
}

function timedOut(timeoutType) {
  return closedWith(new TimeoutFailure(`activity ${timeoutType} timeout`, undefined, timeoutType));
}

function runnerWith({ makeClient, clientError, runInFunction, budgetMs = 45_000, suffix = 'aabbccdd', clock } = {}) {
  const calls = { started: [], handles: [], inFunction: [], logged: [], deadlines: [], stopped: [] };
  let ticks = 0;
  const runner = createFastAuditRunner({
    getClient: async () => {
      if (clientError) throw clientError;
      return withGrpcDeadline(makeClient(calls), calls);
    },
    runInFunction: async (url, budget) => {
      calls.inFunction.push({ url, budget });
      return (runInFunction ?? ((target) => auditFor(target, 'function')))(url, budget);
    },
    budgetMs,
    now: clock ?? (() => new Date(NOW.getTime() + ticks++ * 1000)),
    randomSuffix: () => suffix,
    log: (fields) => calls.logged.push(fields),
  });
  return { runner, calls };
}

function withGrpcDeadline(client, calls) {
  let inside = 0;
  const guard = (handle) =>
    handle && {
      ...handle,
      result: () => {
        assert.ok(inside > 0, 'every call to Temporal carries the client deadline');
        return handle.result();
      },
      cancel: async () => {
        calls.stopped.push('cancel');
      },
      terminate: async () => {
        calls.stopped.push('terminate');
      },
    };
  return {
    withDeadline: async (deadline, fn) => {
      calls.deadlines.push(deadline);
      inside++;
      try {
        return await fn();
      } finally {
        inside--;
      }
    },
    activity: {
      start: async (type, options) => {
        assert.ok(inside > 0, 'the start carries the client deadline');
        return guard(await client.activity.start(type, options));
      },
      getHandle: (id) => guard(client.activity.getHandle(id)),
    },
  };
}

function clientReturning(audit) {
  return (calls) => ({
    activity: {
      start: async (type, options) => {
        calls.started.push({ type, options });
        return { result: async () => audit };
      },
      getHandle: (id) => {
        calls.handles.push(id);
        return { result: async () => audit };
      },
    },
  });
}

function clientFailingWith(error) {
  return (calls) => ({
    activity: {
      start: async (type, options) => {
        calls.started.push({ type, options });
        return {
          result: async () => {
            throw error;
          },
        };
      },
      getHandle: () => assert.fail('a started run is never read back by handle'),
    },
  });
}

test('a healthy start runs one attempt on the fast queue and reports the standalone path', async () => {
  const { runner, calls } = runnerWith({
    makeClient: clientReturning(auditFor('example.com', 'activity')),
  });

  const audit = await runner('example.com', { fresh: false, origin: 'https://example.com' });

  assert.equal(audit.tool.path, 'standalone');
  assert.equal(audit.ranBy, 'activity', 'the document must be the activity, not a local re-run');
  assert.equal(calls.inFunction.length, 0, 'nothing runs in the function when the activity answers');

  assert.equal(calls.started.length, 1);
  const [{ type, options }] = calls.started;
  assert.equal(type, AUDIT_FAST_ACTIVITY_TYPE);
  assert.equal(options.taskQueue, AUDIT_FAST_TASK_QUEUE);
  assert.equal(
    options.id,
    HOUR_ID,
    'the ID is the origin and the UTC hour, which is what makes two callers one visit',
  );
  assert.equal(options.idConflictPolicy, 'USE_EXISTING');
  assert.equal(
    options.idReusePolicy,
    'ALLOW_DUPLICATE_FAILED_ONLY',
    'a completed run is shared, a failed one is replaced rather than locking the hour',
  );
  assert.deepEqual(options.args, ['example.com', { budgetMs: ACTIVITY_BUDGET_MS }]);
  assert.equal(options.retry.maximumAttempts, 1, 'a second attempt is a second visit to the target');
  assert.equal(options.scheduleToStartTimeout, SCHEDULE_TO_START_MS);
  assert.equal(options.startToCloseTimeout, START_TO_CLOSE_MS);
  assert.equal(options.scheduleToCloseTimeout, SCHEDULE_TO_CLOSE_MS);
  assert.equal(options.heartbeatTimeout, AUDIT_FAST_HEARTBEAT_TIMEOUT_MS);
});

test('the heartbeat timeout leaves a missed beat of slack and sits inside the activity budget', () => {
  const throttleMs = AUDIT_FAST_HEARTBEAT_TIMEOUT_MS * 0.8;
  assert.equal(AUDIT_FAST_HEARTBEAT_TIMEOUT_MS, 15_000);
  assert.equal(HEARTBEAT_MS, 5_000);
  assert.ok(2 * HEARTBEAT_MS <= throttleMs, 'the worker sends a beat at least two pump beats apart');
  assert.ok(AUDIT_FAST_HEARTBEAT_TIMEOUT_MS < ACTIVITY_BUDGET_MS);
  assert.ok(AUDIT_FAST_HEARTBEAT_TIMEOUT_MS < START_TO_CLOSE_MS);
});

test('the timeouts nest: activity budget and margin, start-to-close, schedule-to-close, backstop, request budget, function limit', async () => {
  const { register } = await import('tsx/esm/api');
  register();
  const { AUDIT_BUDGET_MS, VERCEL_FUNCTION_LIMIT_SECONDS } = await import('../src/lib/fast-audit.mjs');
  const { readFileSync } = await import('node:fs');
  const config = readFileSync(new URL('../astro.config.mjs', import.meta.url), 'utf8');
  const stated = /adapter: vercel\(\{\n(?: {4}.*\n)*? {4}maxDuration: (\d+),\n/.exec(config);
  assert.ok(stated, 'the Vercel adapter states maxDuration in astro.config.mjs');
  assert.equal(Number(stated[1]), VERCEL_FUNCTION_LIMIT_SECONDS, 'the code and the config state one limit');

  assert.equal(MAXIMUM_ATTEMPTS, 1);
  assert.ok(ACTIVITY_BUDGET_MS + ACTIVITY_MARGIN_MS < START_TO_CLOSE_MS);
  assert.ok(START_TO_CLOSE_MS <= SCHEDULE_TO_CLOSE_MS);
  assert.ok(SCHEDULE_TO_START_MS < SCHEDULE_TO_CLOSE_MS);
  assert.ok(SCHEDULE_TO_CLOSE_MS < BACKSTOP_MS);
  assert.ok(BACKSTOP_MS < AUDIT_BUDGET_MS);
  assert.ok(AUDIT_BUDGET_MS < VERCEL_FUNCTION_LIMIT_SECONDS * 1000);
});

test('the backstop is a gRPC deadline on the start and the result, never past the request budget', async () => {
  const { runner, calls } = runnerWith({
    makeClient: clientReturning(auditFor('example.com', 'activity')),
    clock: () => NOW,
  });

  await runner('example.com', { fresh: false, origin: 'https://example.com' });

  assert.deepEqual(
    calls.deadlines.map((deadline) => deadline.getTime()),
    [NOW.getTime() + BACKSTOP_MS, NOW.getTime() + BACKSTOP_MS],
  );

  const late = [NOW.getTime(), NOW.getTime() + 8_000];
  let index = 0;
  const slow = runnerWith({
    makeClient: clientReturning(auditFor('example.com', 'activity')),
    clock: () => new Date(late[Math.min(index++, late.length - 1)]),
  });
  await slow.runner('example.com', { fresh: false, origin: 'https://example.com' });
  assert.equal(
    slow.calls.deadlines[0].getTime(),
    NOW.getTime() + 45_000,
    'a slow connect does not push the backstop past the request budget',
  );
});

test('a start refused as a duplicate reads the finished result back and says it was shared', async () => {
  const shared = auditFor('example.com', 'an earlier caller');
  const { runner, calls } = runnerWith({
    makeClient: (record) => ({
      activity: {
        start: async (type, options) => {
          record.started.push({ type, options });
          throw alreadyStarted();
        },
        getHandle: (id) => {
          record.handles.push(id);
          return { result: async () => shared };
        },
      },
    }),
  });

  const audit = await runner('example.com', { fresh: false, origin: 'https://example.com' });

  assert.equal(audit.tool.path, 'standalone-shared');
  assert.equal(audit.ranBy, 'an earlier caller');
  assert.deepEqual(
    calls.handles,
    [HOUR_ID],
    'the finished result is read back by the same ID the start was refused under',
  );
  assert.equal(calls.inFunction.length, 0, 'a dedup hit is a success, never a fallback');
});

test('a start after the hour ID failed runs again rather than reading the failure back', async () => {
  const { runner, calls } = runnerWith({
    makeClient: (record) => ({
      activity: {
        start: async (type, options) => {
          record.started.push({ type, options });
          return { result: async () => auditFor('example.com', 'the replacement run') };
        },
        getHandle: () => assert.fail('a failed run is replaced, never read back'),
      },
    }),
  });

  const audit = await runner('example.com', { fresh: false, origin: 'https://example.com' });

  assert.equal(audit.tool.path, 'standalone', 'a replacement run is not a shared one');
  assert.equal(audit.ranBy, 'the replacement run');
  assert.deepEqual(calls.handles, [], 'nothing is read back by handle');
  assert.equal(calls.started[0].options.id, HOUR_ID, 'the replacement keeps the hour bucket');
  assert.equal(calls.inFunction.length, 0, 'the hour is not sent through the fallback');
});

test('fresh: true adds a suffix and drops both dedup policies', async () => {
  const { runner, calls } = runnerWith({
    makeClient: clientReturning(auditFor('example.com', 'activity')),
    suffix: '0f1e2d3c',
  });

  const audit = await runner('example.com', { fresh: true, origin: 'https://example.com' });

  assert.equal(audit.tool.path, 'standalone');
  const [{ options }] = calls.started;
  assert.equal(options.id, `${HOUR_ID}:0f1e2d3c`);
  assert.equal(options.idConflictPolicy, undefined, 'a unique ID has nothing to conflict with');
  assert.equal(
    options.idReusePolicy,
    undefined,
    'a reuse policy on a unique ID is a rule waiting for the day the suffix repeats',
  );
});

test('fallback 1: no Temporal client runs the audit in the function', async () => {
  const { runner, calls } = runnerWith({
    clientError: new Error('The deep tier is not configured on this deployment'),
  });

  const audit = await runner('example.com', { fresh: false, origin: 'https://example.com' });

  assert.equal(audit.tool.path, 'function');
  assert.equal(audit.ranBy, 'function');
  assert.equal(calls.inFunction.length, 1);
  assert.equal(calls.logged[0].outcome, 'fast-audit-fallback');
  assert.match(calls.logged[0].reason, /not configured/);
});

test('fallback 2: a start the server answered with an error runs the audit in the function', async () => {
  const { runner, calls } = runnerWith({
    makeClient: () => ({
      activity: {
        start: async () => {
          throw new Error('14 UNAVAILABLE: no connection established');
        },
        getHandle: () => assert.fail('a failed start is not a duplicate and must not be read back'),
      },
    }),
  });

  const audit = await runner('example.com', { fresh: false, origin: 'https://example.com' });

  assert.equal(audit.tool.path, 'function');
  assert.equal(calls.inFunction.length, 1);
  assert.match(calls.logged[0].reason, /UNAVAILABLE/);
});

test('fallback 3: a schedule-to-start timeout runs the audit in the function, because no attempt started', async () => {
  const { runner, calls } = runnerWith({ makeClient: clientFailingWith(timedOut('SCHEDULE_TO_START')) });

  const audit = await runner('example.com', { fresh: false, origin: 'https://example.com' });

  assert.equal(audit.tool.path, 'function');
  assert.equal(calls.logged[0].reason, 'activity SCHEDULE_TO_START timeout');
});

test('the fallback gets the rest of the request budget, capped at the activity budget', async () => {
  const times = [NOW.getTime(), NOW.getTime() + 20_000];
  let index = 0;
  const { runner, calls } = runnerWith({
    clientError: new Error('no configuration'),
    clock: () => new Date(times[Math.min(index++, times.length - 1)]),
  });
  await runner('example.com', { fresh: false, origin: 'https://example.com' });
  assert.equal(calls.inFunction[0].budget, 25_000);

  const quick = runnerWith({ clientError: new Error('no configuration'), clock: () => NOW });
  await quick.runner('example.com', { fresh: false, origin: 'https://example.com' });
  assert.equal(quick.calls.inFunction[0].budget, ACTIVITY_BUDGET_MS);
});

const PLAIN_TEXT = {
  timeout: 'The audit of https://example.com ran out of time and was not run a second time. Try again in a few minutes.',
  refused:
    'The audit worker could not finish the audit of https://example.com, and it was not run a second time. Try again in a few minutes.',
  'bad-address': 'https://example.com cannot be audited: give a public website address, such as example.com.',
  cancelled: 'The audit of https://example.com was stopped before it finished. Run it again.',
};

test('a fallback with under five seconds left is a timeout answer, not an empty audit', async () => {
  const spentTo = (left) => {
    const times = [NOW.getTime(), NOW.getTime() + 45_000 - left];
    let index = 0;
    return runnerWith({
      clientError: new Error('no configuration'),
      clock: () => new Date(times[Math.min(index++, times.length - 1)]),
    });
  };

  const short = spentTo(FALLBACK_MINIMUM_MS - 1);
  await assert.rejects(short.runner('example.com', { fresh: false, origin: 'https://example.com' }), (err) => {
    assert.ok(err instanceof FastAuditFailed);
    assert.equal(err.kind, 'timeout');
    assert.equal(err.message, PLAIN_TEXT.timeout);
    return true;
  });
  assert.equal(short.calls.inFunction.length, 0, 'nothing is fetched to fill an empty report');

  const enough = spentTo(FALLBACK_MINIMUM_MS);
  const audit = await enough.runner('example.com', { fresh: false, origin: 'https://example.com' });
  assert.equal(audit.tool.path, 'function');
  assert.equal(enough.calls.inFunction[0].budget, FALLBACK_MINIMUM_MS);
});

const NO_SECOND_AUDIT = [
  ['a start-to-close timeout', () => timedOut('START_TO_CLOSE'), 'timeout'],
  ['a schedule-to-close timeout', () => timedOut('SCHEDULE_TO_CLOSE'), 'timeout'],
  ['a heartbeat timeout', () => timedOut('HEARTBEAT'), 'timeout'],
  ['the backstop deadline', () => deadlineExceeded(), 'timeout'],
  ['a refused target', () => closedWith(ApplicationFailure.nonRetryable('refused to audit', 'BlockedTarget')), 'bad-address'],
  ['an activity failure', () => closedWith(ApplicationFailure.create({ message: 'engine crashed' })), 'refused'],
  ['a lost connection while waiting', () => new ServiceError('Failed to get activity result'), 'refused'],
  ['a cancel', () => closedWith(new CancelledFailure('Activity cancelled')), 'cancelled'],
  ['a terminate', () => closedWith(new TerminatedFailure('Activity terminated')), 'refused'],
  [
    'a worker shutdown',
    () => closedWith(ApplicationFailure.retryable('Worker is shutting down and this activity did not complete in time', 'WorkerShutdown')),
    'refused',
  ],
  ['a cancel reason nested under an application failure', () => closedWith(ApplicationFailure.create({ message: 'wrapped', cause: new CancelledFailure('CANCELLED') })), 'refused'],
];

for (const [what, makeError, kind] of NO_SECOND_AUDIT) {
  test(`${what} after the start is an error answer of kind ${kind}, with no audit in the function`, async () => {
    const { runner, calls } = runnerWith({ makeClient: clientFailingWith(makeError()) });

    const failure = await runner('example.com', { fresh: false, origin: 'https://example.com' }).then(
      () => assert.fail('an attempt that may have run is never followed by a second audit'),
      (err) => err,
    );

    assert.ok(failure instanceof FastAuditFailed);
    assert.equal(failure.kind, kind);
    assert.equal(failure.message, PLAIN_TEXT[kind]);
    assert.doesNotMatch(failure.message, /Activity|DEADLINE_EXCEEDED|TIMEOUT|timeout|ApplicationFailure/);
    assert.equal(calls.logged[0].reason, failure.reason, 'the raw reason goes to the log line, not the caller');
    assert.notEqual(failure.reason, failure.message);
    assert.equal(calls.inFunction.length, 0);
    assert.equal(calls.logged[0].outcome, 'fast-audit-failed');
    assert.deepEqual(calls.stopped, [], 'the runner never cancels or terminates an activity');
  });
}

test('a start cut off by its deadline may have landed, so it is an error answer, not a fallback', async () => {
  const { runner, calls } = runnerWith({
    makeClient: () => ({
      activity: {
        start: async () => {
          throw deadlineExceeded();
        },
        getHandle: () => assert.fail('a start that timed out is not a duplicate'),
      },
    }),
  });

  await assert.rejects(runner('example.com', { fresh: false, origin: 'https://example.com' }), (err) => {
    assert.ok(err instanceof FastAuditFailed);
    assert.equal(err.kind, 'timeout');
    return true;
  });
  assert.equal(calls.inFunction.length, 0);
});

test('a backstop that fires ends the long poll through the deadline and leaves no poll open', async () => {
  let open = 0;
  const { runner, calls } = runnerWith({
    makeClient: () => ({
      activity: {
        start: async () => ({
          result: async () => {
            open++;
            try {
              throw deadlineExceeded();
            } finally {
              open--;
            }
          },
        }),
      },
    }),
  });

  await assert.rejects(runner('example.com', { fresh: false, origin: 'https://example.com' }), FastAuditFailed);
  assert.equal(open, 0);
  assert.equal(calls.deadlines.length, 2);
  assert.deepEqual(calls.stopped, []);
});

test('the runner source names no cancel or terminate call', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../src/lib/mcp-fast-standalone.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\.(cancel|terminate)\s*\(/);
});

test('a fallback audit that itself fails is still a tool error, not a silent empty report', async () => {
  const { runner } = runnerWith({
    clientError: new Error('no configuration'),
    runInFunction: () => {
      throw new Error('"nope" is not a URL.');
    },
  });

  await assert.rejects(runner('nope', { fresh: false, origin: 'https://nope' }), /is not a URL/);
});

test('withPath copies the document rather than writing into a shared result', () => {
  const shared = auditFor('example.com', 'activity');
  const tagged = withPath(shared, 'standalone-shared');

  assert.equal(tagged.tool.path, 'standalone-shared');
  assert.equal(shared.tool.path, undefined, 'the result another caller is holding is untouched');
  assert.equal(tagged.tool.name, shared.tool.name, 'the rest of the header rides along');
});

test('a run that crosses the top of the hour reports the ID it was actually named with', async () => {
  const readings = [
    new Date('2026-09-04T13:59:59.900Z'),
    new Date('2026-09-04T14:00:00.100Z'),
  ];
  let index = 0;
  const { runner, calls } = runnerWith({
    makeClient: clientReturning(auditFor('example.com', 'activity')),
    clock: () => readings[Math.min(index++, readings.length - 1)],
  });

  const audit = await runner('example.com', { fresh: false, origin: 'https://example.com' });

  assert.equal(calls.started[0].options.id, 'audit:https://example.com:2026-09-04T14');
  assert.equal(audit.tool.activityId, calls.started[0].options.id, 'the ID that started the run is the ID reported');
  assert.notEqual(
    audit.tool.activityId,
    'audit:https://example.com:2026-09-04T13',
    'the bucket a rebuild from the request clock would have named',
  );
});

test('the dedup read reports the ID it read back, and an in-function run reports none', async () => {
  const shared = runnerWith({
    makeClient: (calls) => ({
      activity: {
        start: async () => {
          throw alreadyStarted();
        },
        getHandle: (id) => {
          calls.handles.push(id);
          return { result: async () => auditFor('example.com', 'activity') };
        },
      },
    }),
  });
  const reused = await shared.runner('example.com', { fresh: false, origin: 'https://example.com' });
  assert.equal(reused.tool.path, 'standalone-shared');
  assert.equal(reused.tool.activityId, HOUR_ID);

  const local = runnerWith({ clientError: new Error('no connection') });
  const inFunction = await local.runner('example.com', { fresh: false, origin: 'https://example.com' });
  assert.equal(inFunction.tool.path, 'function');
  assert.equal('activityId' in inFunction.tool, false, 'there is no activity to name');
});
