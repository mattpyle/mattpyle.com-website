import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { ApplicationFailure, CancelledFailure, Context } from '@temporalio/activity';
import { Client, WorkflowFailedError } from '@temporalio/client';
import proto from '@temporalio/proto';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { ActivityFailure, RetryState, TimeoutFailure, TimeoutType } from '@temporalio/common';
import { ActivityCancellationType } from '@temporalio/workflow';
import { QUEUE_FINDINGS, QUEUE_FIX } from '../../src/config.js';
import {
  type FixBaseCheckInput,
  type FixBaseCheckResult,
  type FixPublishInput,
  type FixWorkInput,
  type FixWorkResult,
  type WorkOutcome,
} from '../../src/activities/fix-attempt.js';
import {
  FIX_BASE_CHECK_OPTIONS,
  FIX_PUBLISH_FAST_OPTIONS,
  FIX_PUBLISH_SLOW_OPTIONS,
  FIX_WORK_OPTIONS,
  baseRedAtBound,
  type FixAttemptResult,
} from '../../src/workflows/fix-attempt.js';
import { bounded, createLocalEnv, createTestEnv, skipResult } from '../helpers/test-env.js';
import { cancelRequested, lastAttemptMs, quietRun } from '../helpers/run-events.js';
import { gate } from '../helpers/until.js';
import { workflowBundle } from '../helpers/workflow-bundle.js';

const WORKFLOW_ID = 'fix-attempt/mattpyle-com/a-key/2026-12-05T091200Z';
const INPUT = { repo: 'mattpyle/argus', site: 'mattpyle-com', key: 'a-key' };
const BRANCH = 'steward/fix-attempt/mattpyle-com/a-key/2026-12-05T091200Z';
const PR_URL = 'https://github.com/o/r/pull/1';

function workResult(outcome: WorkOutcome): FixWorkResult {
  return {
    outcome,
    model: 'claude-test',
    claude: null,
    looks: [],
    checks: [],
    parts: [],
    memoryBefore: null,
    memoryAfter: null,
    isolation: null,
    agentEnvNames: [],
    totalMs: 0,
  };
}
const BRANCH_OUTCOME: WorkOutcome = { kind: 'branch', branch: BRANCH, commitSha: 'abc', files: ['a.md'], reused: false, pr: { title: 'Proof: t', body: 'b' } };

const BASE_SHA = 'base-green-sha';
const green = async (): Promise<FixBaseCheckResult> => ({ kind: 'green', sha: BASE_SHA });

type Activities = {
  fixBaseCheck?(input: FixBaseCheckInput): Promise<FixBaseCheckResult>;
  fixWork(input: FixWorkInput): Promise<FixWorkResult>;
  fixPublish(input: FixPublishInput): Promise<{ prUrl: string }>;
};

test('the real values: Work\'s timeouts, retry, cancellation type and queue, and Publish\'s two phases', () => {
  assert.equal(FIX_WORK_OPTIONS.taskQueue, QUEUE_FIX);
  assert.equal(FIX_WORK_OPTIONS.startToCloseTimeout, '60 minutes');
  assert.equal(FIX_WORK_OPTIONS.heartbeatTimeout, '60 seconds');
  assert.equal(FIX_WORK_OPTIONS.cancellationType, ActivityCancellationType.WAIT_CANCELLATION_COMPLETED);
  assert.deepEqual(
    { ...FIX_WORK_OPTIONS.retry, nonRetryableErrorTypes: undefined },
    { maximumAttempts: 3, initialInterval: '30 seconds', backoffCoefficient: 2, nonRetryableErrorTypes: undefined },
  );
  assert.equal(FIX_BASE_CHECK_OPTIONS.taskQueue, QUEUE_FINDINGS);
  assert.equal(FIX_BASE_CHECK_OPTIONS.startToCloseTimeout, '1 minute');
  assert.equal(FIX_BASE_CHECK_OPTIONS.scheduleToCloseTimeout, '3 days');
  assert.deepEqual(FIX_BASE_CHECK_OPTIONS.retry, { initialInterval: '10 minutes', backoffCoefficient: 1 }, 'a fixed interval with no limit on attempts');
  assert.ok(!('heartbeatTimeout' in FIX_BASE_CHECK_OPTIONS), 'a read of seconds sends no heartbeat');
  assert.equal(FIX_PUBLISH_FAST_OPTIONS.taskQueue, QUEUE_FINDINGS);
  assert.deepEqual(FIX_PUBLISH_FAST_OPTIONS.retry, { initialInterval: '1 second', backoffCoefficient: 2, maximumInterval: '30 seconds', maximumAttempts: 8 });
  assert.equal(FIX_PUBLISH_SLOW_OPTIONS.taskQueue, QUEUE_FINDINGS);
  assert.deepEqual(FIX_PUBLISH_SLOW_OPTIONS.retry, { initialInterval: '10 minutes', backoffCoefficient: 1 });
  assert.ok(!('maximumAttempts' in FIX_PUBLISH_SLOW_OPTIONS.retry), 'the slow phase has no limit on attempts');
});

let env: TestWorkflowEnvironment;

async function runReal(activities: Activities) {
  const bundle = await workflowBundle();
  const findings = await Worker.create({
    connection: env.nativeConnection,
    taskQueue: QUEUE_FINDINGS,
    workflowBundle: bundle,
    activities: { fixPublish: activities.fixPublish, fixBaseCheck: activities.fixBaseCheck ?? green },
  });
  const fix = await Worker.create({ connection: env.nativeConnection, taskQueue: QUEUE_FIX, activities: { fixWork: activities.fixWork } });
  return fix.runUntil(
    findings.runUntil(
      bounded(
        skipResult(env, env.client.workflow.start('fixAttemptWorkflow', { taskQueue: QUEUE_FINDINGS, workflowId: WORKFLOW_ID, args: [INPUT] }))
          .then(
            (result) => ({ result: result as FixAttemptResult, error: undefined }),
            (error: unknown) => ({ result: undefined, error }),
          ),
      ),
    ),
  );
}

function failureCause(error: unknown): ApplicationFailure {
  assert.ok(error instanceof WorkflowFailedError, String(error));
  const cause = (error.cause as { cause?: unknown })?.cause;
  assert.ok(cause instanceof ApplicationFailure, String(cause));
  return cause;
}

test('Work\'s branch goes to Publish, and the result is the pull request; Work gets the workflow ID', async () => {
  env = await createTestEnv();
  try {
    const inputs: FixWorkInput[] = [];
    const published: FixPublishInput[] = [];
    const { result } = await runReal({
      fixWork: async (input) => {
        inputs.push(input);
        return workResult(BRANCH_OUTCOME);
      },
      fixPublish: async (input) => {
        published.push(input);
        return { prUrl: PR_URL };
      },
    });
    assert.equal(result?.outcome, 'pull-request');
    assert.equal(result?.prUrl, PR_URL);
    assert.deepEqual(
      inputs,
      [{ ...INPUT, workflowId: WORKFLOW_ID, loop: true, baseSha: BASE_SHA, recutOnOverlap: true }],
      "with no proof flag, Work is told it is the loop's fixer, and gets the commit the base check found green",
    );
    assert.deepEqual(result?.base, { sha: BASE_SHA, red: null, known: true });
    assert.deepEqual(published, [{ branch: BRANCH, pr: { title: 'Proof: t', body: 'b' } }]);
  } finally {
    await env.teardown();
  }
});

function commandsOf(history: { events?: proto.temporal.api.history.v1.IHistoryEvent[] | null }): string[] {
  return (history.events ?? []).map((event) => {
    const type = proto.temporal.api.enums.v1.EventType[event.eventType ?? 0];
    const scheduled = event.activityTaskScheduledEventAttributes;
    if (!scheduled) return type;
    const retry = scheduled.retryPolicy;
    return `${type} ${scheduled.activityType?.name} on ${scheduled.taskQueue?.name} start-to-close ${scheduled.startToCloseTimeout?.seconds} schedule-to-close ${scheduled.scheduleToCloseTimeout?.seconds} heartbeat ${scheduled.heartbeatTimeout?.seconds} attempts ${retry?.maximumAttempts} interval ${retry?.initialInterval?.seconds} coefficient ${retry?.backoffCoefficient}`;
  });
}

test(`a closed proof run's input and the loop's issue the same commands, and both are read as the loop's`, async () => {
  env = await createTestEnv();
  try {
    const inputs: FixWorkInput[] = [];
    const checks: FixBaseCheckInput[] = [];
    const bundle = await workflowBundle();
    const findings = await Worker.create({
      connection: env.nativeConnection,
      taskQueue: QUEUE_FINDINGS,
      workflowBundle: bundle,
      activities: {
        fixPublish: async () => ({ prUrl: PR_URL }),
        fixBaseCheck: async (input: FixBaseCheckInput) => {
          checks.push(input);
          return green();
        },
      },
    });
    const fix = await Worker.create({
      connection: env.nativeConnection,
      taskQueue: QUEUE_FIX,
      activities: {
        fixWork: async (input: FixWorkInput) => {
          inputs.push(input);
          return workResult(BRANCH_OUTCOME);
        },
      },
    });
    const start = (workflowId: string, args: unknown) =>
      skipResult(env, env.client.workflow.start('fixAttemptWorkflow', { taskQueue: QUEUE_FINDINGS, workflowId, args: [args] }));
    const [proofId, loopId, afterId] = ['proof', 'loop', 'after'].map((name) => `fix-attempt/mattpyle-com/a-key/${name}`);
    const earlier = 'https://github.com/o/r/pull/7';
    await fix.runUntil(
      findings.runUntil(
        bounded(
          (async () => {
            await start(proofId, { ...INPUT, proof: true });
            await start(loopId, INPUT);
            await start(afterId, { ...INPUT, afterPr: earlier });
          })(),
        ),
      ),
    );
    const histories = await Promise.all([proofId, loopId, afterId].map((id) => env.client.workflow.getHandle(id).fetchHistory()));
    const [proof, loop, after] = histories.map(commandsOf);
    assert.deepEqual(loop, proof, "the loop's mode schedules the same activities, in the same order, with the same options");
    assert.deepEqual(after, proof);
    const scheduled = proof.filter((line) => line.startsWith('EVENT_TYPE_ACTIVITY_TASK_SCHEDULED'));
    assert.equal(
      scheduled[0],
      'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED fixBaseCheck on steward-findings start-to-close 60 schedule-to-close 259200 heartbeat 0 attempts 0 interval 600 coefficient 1',
      'the base check runs first, with its own options',
    );
    assert.ok(proof.includes('EVENT_TYPE_MARKER_RECORDED'), 'behind its marker');
    assert.ok(scheduled[1].startsWith('EVENT_TYPE_ACTIVITY_TASK_SCHEDULED fixWork on steward-fix'), proof.join('\n'));
    assert.ok(proof.some((line) => line.startsWith('EVENT_TYPE_ACTIVITY_TASK_SCHEDULED fixPublish on steward-findings')), proof.join('\n'));

    const byId = (id: string) => inputs.find((input) => input.workflowId === id);
    assert.deepEqual(byId(proofId), { ...INPUT, workflowId: proofId, loop: true, baseSha: BASE_SHA, recutOnOverlap: true }, 'a proof input is read past');
    assert.deepEqual(byId(loopId), { ...INPUT, workflowId: loopId, loop: true, baseSha: BASE_SHA, recutOnOverlap: true });
    assert.deepEqual(byId(afterId), { ...INPUT, workflowId: afterId, loop: true, afterPr: earlier, baseSha: BASE_SHA, recutOnOverlap: true });
    assert.deepEqual(checks, [{ ...INPUT, loop: true }, { ...INPUT, loop: true }, { ...INPUT, loop: true, afterPr: earlier }]);
  } finally {
    await env.teardown();
  }
});

const OUTCOMES: Array<[WorkOutcome, FixAttemptResult['outcome']]> = [
  [{ kind: 'checks-failed', check: 'npm test', exitCode: 1, timedOut: false, tail: 'x' }, 'checks-failed'],
  [{ kind: 'refused', reason: 'a.md is binary' }, 'refused'],
  [{ kind: 'no-change', finalMessage: null }, 'no-change'],
  [{ kind: 'agent-failed', reason: 'stalled', finalMessage: null }, 'agent-failed'],
];
for (const [outcome, expected] of OUTCOMES) {
  test(`Work's ${outcome.kind} is the result ${expected}: Publish never runs, and nothing is retried`, async () => {
    env = await createTestEnv();
    try {
      let works = 0;
      let publishes = 0;
      const { result } = await runReal({
        fixWork: async () => {
          works += 1;
          return workResult(outcome);
        },
        fixPublish: async () => {
          publishes += 1;
          return { prUrl: PR_URL };
        },
      });
      assert.equal(result?.outcome, expected);
      assert.equal(result?.prUrl, null);
      assert.ok(result?.reason, 'the result says why');
      assert.equal(works, 1);
      assert.equal(publishes, 0);
    } finally {
      await env.teardown();
    }
  });
}

const RED = (sha = 'red-sha') =>
  ApplicationFailure.create({ type: 'BaseRed', message: 'red', details: [{ check: 'Site tests & astro check', sha, conclusion: 'failure', url: null }] });
const NOT_KNOWN = (status: string | null = 'in_progress') =>
  ApplicationFailure.create({ type: 'BaseNotKnown', message: 'not known', details: [{ sha: 'pending-sha', status, conclusion: null }] });

async function withBaseCheck(fail: (attempt: number) => Error | null) {
  let works = 0;
  const attempts: number[] = [];
  const run = await runReal({
    fixBaseCheck: async () => {
      const attempt = Context.current().info.attempt;
      attempts.push(attempt);
      const err = fail(attempt);
      if (err) throw err;
      return green();
    },
    fixWork: async () => {
      works += 1;
      return workResult(BRANCH_OUTCOME);
    },
    fixPublish: async () => ({ prUrl: PR_URL }),
  });
  return { ...run, works, attempts };
}

test('a base check red twice and then green goes on to Work with the green commit, ten minutes apart, nothing in the history', async () => {
  env = await createTestEnv();
  try {
    const { result, works, attempts } = await withBaseCheck((attempt) => (attempt <= 2 ? RED() : null));
    assert.equal(result?.outcome, 'pull-request');
    assert.deepEqual(attempts, [1, 2, 3], 'Temporal retried it; the workflow has no loop');
    assert.equal(works, 1);
    assert.deepEqual(result?.base, { sha: BASE_SHA, red: null, known: true });
    const history = await env.client.workflow.getHandle(WORKFLOW_ID).fetchHistory();
    const types = commandsOf(history).filter((line) => line.startsWith('EVENT_TYPE_ACTIVITY_TASK_SCHEDULED'));
    assert.equal(types.length, 3, 'one scheduled event each for the base check, Work and Publish');
  } finally {
    await env.teardown();
  }
});

test('a BaseRed at the bound ends the attempt base-red, naming the red check and its commit; Work never runs', async () => {
  env = await createTestEnv();
  try {
    const { result, works, attempts } = await withBaseCheck(() => RED('abc123'));
    assert.equal(result?.outcome, 'base-red');
    assert.equal(result?.work, null);
    assert.equal(works, 0);
    assert.match(result?.reason ?? '', /Site tests & astro check ended failure on abc123/);
    assert.deepEqual(result?.base, { sha: 'abc123', red: { check: 'Site tests & astro check', sha: 'abc123' }, known: true });
    assert.ok(attempts.length >= 400 && attempts.length <= 433, `about 430 reads in three days: ${attempts.length}`);
  } finally {
    await env.teardown();
  }
});

test('a BaseNotKnown at the bound ends base-red, saying CI gave no result for master, with the last state', async () => {
  env = await createTestEnv();
  try {
    const { result, works } = await withBaseCheck(() => NOT_KNOWN('in_progress'));
    assert.equal(result?.outcome, 'base-red');
    assert.equal(works, 0);
    assert.equal(result?.reason, 'CI gave no result for master in three days; the last read found the run in_progress on pending-sha');
    assert.deepEqual(result?.base, { sha: 'pending-sha', red: null, known: false });
  } finally {
    await env.teardown();
  }
});

test('a retryable GitHub error as the last read, such as a rate limit, ends base-red with "CI gave no result", not a failed child', async () => {
  env = await createTestEnv();
  try {
    const { result, error } = await withBaseCheck(() => ApplicationFailure.create({ type: 'RateLimited', message: 'rate limited', nonRetryable: false }));
    assert.equal(error, undefined, String(error));
    assert.equal(result?.outcome, 'base-red');
    assert.equal(result?.reason, 'CI gave no result for master in three days');
    assert.deepEqual(result?.base, { sha: null, red: null, known: false });
  } finally {
    await env.teardown();
  }
});

test('an error the base check does not retry, such as a refused credential, fails the child at once', async () => {
  env = await createTestEnv();
  try {
    const { error, works, attempts } = await withBaseCheck(() => ApplicationFailure.nonRetryable('GitHub rejected the credential (401)', 'AuthError'));
    assert.equal(failureCause(error).type, 'AuthError');
    assert.deepEqual(attempts, [1]);
    assert.equal(works, 0);
  } finally {
    await env.teardown();
  }
});

test("a refusal by the base check's gate is the outcome refused, with no Work and no base", async () => {
  env = await createTestEnv();
  try {
    let works = 0;
    const { result } = await runReal({
      fixBaseCheck: async () => ({ kind: 'refused', reason: 'a-key does not go to the fixer: its status is resolved' }),
      fixWork: async () => {
        works += 1;
        return workResult(BRANCH_OUTCOME);
      },
      fixPublish: async () => ({ prUrl: PR_URL }),
    });
    assert.equal(result?.outcome, 'refused');
    assert.equal(result?.work, null);
    assert.equal(result?.base, null);
    assert.match(result?.reason ?? '', /status is resolved/);
    assert.equal(works, 0);
  } finally {
    await env.teardown();
  }
});

test('at the bound the child decides by the retry state and the whole chain of causes: a BaseRed under a schedule-to-close timeout counts', () => {
  const underTimeout = (cause: Error) => {
    const timeout = new TimeoutFailure('schedule-to-close', undefined, TimeoutType.SCHEDULE_TO_CLOSE);
    Object.defineProperty(timeout, 'cause', { value: cause });
    return timeout;
  };
  const failure = (state: RetryState, cause: Error) => new ActivityFailure('failed', 'fixBaseCheck', '1', state, 'w', cause);
  const red = baseRedAtBound(failure(RetryState.TIMEOUT, underTimeout(RED('def456'))));
  assert.deepEqual(red?.base, { sha: 'def456', red: { check: 'Site tests & astro check', sha: 'def456' }, known: true });
  const bare = baseRedAtBound(failure(RetryState.TIMEOUT, underTimeout(new TimeoutFailure('start-to-close', undefined, TimeoutType.START_TO_CLOSE))));
  assert.equal(bare?.reason, 'CI gave no result for master in three days');
  assert.match(baseRedAtBound(failure(RetryState.TIMEOUT, NOT_KNOWN(null)))?.reason ?? '', /the last read found no run on pending-sha$/);
  assert.equal(baseRedAtBound(failure(RetryState.NON_RETRYABLE_FAILURE, RED())), null);
  assert.equal(baseRedAtBound(new Error('not an activity failure')), null);
});

test('a lost worker is retried, and after the third attempt the workflow fails', async () => {
  env = await createTestEnv();
  try {
    const attempts: number[] = [];
    const { error } = await runReal({
      fixWork: async () => {
        attempts.push(Context.current().info.attempt);
        throw ApplicationFailure.create({ type: 'WorkStopped', message: 'the worker went away' });
      },
      fixPublish: async () => ({ prUrl: PR_URL }),
    });
    assert.deepEqual(attempts, [1, 2, 3]);
    assert.equal(failureCause(error).type, 'WorkStopped');
  } finally {
    await env.teardown();
  }
});

test('a fault ends the workflow after one attempt of Work', async () => {
  env = await createTestEnv();
  try {
    const attempts: number[] = [];
    const { error } = await runReal({
      fixWork: async () => {
        attempts.push(Context.current().info.attempt);
        throw ApplicationFailure.create({ type: 'SudoRefused', message: 'sudo: a password is required' });
      },
      fixPublish: async () => ({ prUrl: PR_URL }),
    });
    assert.deepEqual(attempts, [1]);
    assert.equal(failureCause(error).type, 'SudoRefused');
  } finally {
    await env.teardown();
  }
});

test('GitHub refusing Publish is the outcome publish-refused, and Work does not run again', async () => {
  env = await createTestEnv();
  try {
    let works = 0;
    const publishes: number[] = [];
    const { result } = await runReal({
      fixWork: async () => {
        works += 1;
        return workResult(BRANCH_OUTCOME);
      },
      fixPublish: async () => {
        publishes.push(Context.current().info.attempt);
        throw ApplicationFailure.nonRetryable('GitHub rejected the request as unprocessable (422): No commits between master and the branch', 'UnprocessableRequest');
      },
    });
    assert.equal(result?.outcome, 'publish-refused');
    assert.equal(result?.branch, BRANCH);
    assert.match(result?.reason ?? '', /UnprocessableRequest/);
    assert.equal(works, 1);
    assert.deepEqual(publishes, [1], 'a permanent error is not retried, fast or slow');
  } finally {
    await env.teardown();
  }
});

test('a GitHub outage spends the fast phase, the slow phase opens the pull request, and Work runs once', async () => {
  env = await createTestEnv();
  try {
    let works = 0;
    let publishes = 0;
    const { result } = await runReal({
      fixWork: async () => {
        works += 1;
        return workResult(BRANCH_OUTCOME);
      },
      fixPublish: async () => {
        publishes += 1;
        if (publishes <= 9) throw new Error('GitHub 502 for /repos/o/r/pulls: Bad Gateway');
        return { prUrl: PR_URL };
      },
    });
    assert.equal(result?.outcome, 'pull-request');
    assert.equal(works, 1);
    assert.equal(publishes, 10, 'eight fast attempts, then the slow phase: one failure and one success');
  } finally {
    await env.teardown();
  }
});

const STUB_QUEUE = 'fix-attempt-stub';
const stubPath = fileURLToPath(new URL('../helpers/fix-attempt-stub.ts', import.meta.url));

test('a heartbeat timeout gets Work a second attempt, and the run ends in one pull request', async (t) => {
  const local = await createLocalEnv();
  try {
    const client = new Client({ connection: local.connection, namespace: local.namespace });
    const attempts: number[] = [];
    let publishes = 0;
    const dead = gate();
    const worker = await Worker.create({
      connection: local.nativeConnection,
      taskQueue: STUB_QUEUE,
      workflowsPath: stubPath,
      activities: {
        fixWork: async () => {
          const ctx = Context.current();
          attempts.push(ctx.info.attempt);
          if (ctx.info.attempt === 1) {
            ctx.heartbeat({ part: 'agent', step: 'claude -p: starting' });
            await dead.pass();
            throw new Error('released at the end of the test');
          }
          return workResult(BRANCH_OUTCOME);
        },
        fixPublish: async () => {
          publishes += 1;
          return { prUrl: PR_URL };
        },
        fixBaseCheck: green,
      },
    });
    const { result, history } = await worker.runUntil(
      bounded(
        (async () => {
          try {
            const handle = await client.workflow.start('fixAttemptTimeoutStub', { workflowId: WORKFLOW_ID, taskQueue: STUB_QUEUE, args: [INPUT] });
            return { result: (await handle.result()) as FixAttemptResult, history: await handle.fetchHistory() };
          } finally {
            dead.open();
          }
        })(),
      ),
    );
    t.diagnostic(`the second attempt took ${lastAttemptMs(history.events ?? [], 'fixWork')} ms`);
    assert.equal(result.outcome, 'pull-request');
    assert.deepEqual(attempts, [1, 2]);
    assert.equal(publishes, 1);
    const workScheduled = history.events?.find((event) => event.activityTaskScheduledEventAttributes?.activityType?.name === 'fixWork');
    const started = history.events?.find(
      (event) => String(event.activityTaskStartedEventAttributes?.scheduledEventId) === String(workScheduled?.eventId),
    )?.activityTaskStartedEventAttributes;
    assert.equal(started?.attempt, 2);
    assert.equal(
      started?.lastFailure?.timeoutFailureInfo?.timeoutType,
      proto.temporal.api.enums.v1.TimeoutType.TIMEOUT_TYPE_HEARTBEAT,
      'the first attempt ended on its heartbeat timeout',
    );
  } finally {
    await local.teardown();
  }
});

test('a cancel waits for Work to clean up, then the workflow ends cancelled', async () => {
  const local = await createLocalEnv();
  try {
    const client = new Client({ connection: local.connection, namespace: local.namespace });
    const order: string[] = [];
    const cleanup = gate();
    let running!: () => void;
    const started = new Promise<void>((resolve) => (running = resolve));
    const worker = await Worker.create({
      connection: local.nativeConnection,
      taskQueue: STUB_QUEUE,
      workflowsPath: stubPath,
      activities: {
        fixWork: async () => {
          const ctx = Context.current();
          running();
          const beating = setInterval(() => ctx.heartbeat({ part: 'agent', step: 'claude -p' }), 200);
          try {
            await ctx.cancelled;
            throw new Error('unreachable');
          } catch (err) {
            await cleanup.pass();
            order.push('cleaned up');
            throw err instanceof CancelledFailure ? err : new CancelledFailure('cancelled');
          } finally {
            clearInterval(beating);
          }
        },
        fixPublish: async () => ({ prUrl: PR_URL }),
        fixBaseCheck: green,
      },
    });
    const outcome = await worker.runUntil(
      bounded(
        (async () => {
          const handle = await client.workflow.start('fixAttemptStub', { workflowId: WORKFLOW_ID, taskQueue: STUB_QUEUE, args: [INPUT] });
          await started;
          await handle.cancel();
          await cleanup.reached;
          await cancelRequested(handle, 'fixWork');
          await quietRun(handle, { held: ['fixWork'] });
          assert.equal((await handle.describe()).status.name, 'RUNNING', 'the workflow waits for the clean-up');
          cleanup.open();
          const error = await handle.result().then(
            () => undefined,
            (err: unknown) => err,
          );
          order.push('workflow closed');
          return { error, history: await handle.fetchHistory() };
        })(),
      ),
    );
    assert.ok(outcome.error instanceof WorkflowFailedError);
    assert.ok(outcome.error.cause instanceof CancelledFailure, String(outcome.error.cause));
    assert.deepEqual(order, ['cleaned up', 'workflow closed']);
    const types = (outcome.history.events ?? []).map((event) => event.eventType);
    const E = proto.temporal.api.enums.v1.EventType;
    const activityCancelled = types.indexOf(E.EVENT_TYPE_ACTIVITY_TASK_CANCELED);
    assert.ok(activityCancelled >= 0, 'Work ended cancelled');
    assert.ok(activityCancelled < types.indexOf(E.EVENT_TYPE_WORKFLOW_EXECUTION_CANCELED), 'the workflow waited for it');
  } finally {
    await local.teardown();
  }
});

test('master changed a fixed file: Work answers base-moved once, the base is checked again, and the second Work commits with no re-cut left', async () => {
  env = await createTestEnv();
  try {
    const inputs: FixWorkInput[] = [];
    const bases = ['base-before', 'base-after'];
    const published: FixPublishInput[] = [];
    const { result } = await runReal({
      fixBaseCheck: async () => ({ kind: 'green', sha: bases.shift() ?? 'base-extra' }),
      fixWork: async (input) => {
        inputs.push(input);
        if (inputs.length === 1) {
          return workResult({ kind: 'base-moved', base: 'base-before', head: 'base-after', overlap: ['a.md'], reason: 'master changed a.md since the base', finalMessage: null });
        }
        return workResult(BRANCH_OUTCOME);
      },
      fixPublish: async (input) => {
        published.push(input);
        return { prUrl: PR_URL };
      },
    });
    assert.equal(result?.outcome, 'pull-request');
    assert.equal(result?.recuts, 1);
    assert.deepEqual(result?.base, { sha: 'base-after', red: null, known: true });
    assert.deepEqual(
      inputs,
      [
        { ...INPUT, workflowId: WORKFLOW_ID, loop: true, baseSha: 'base-before', recutOnOverlap: true },
        { ...INPUT, workflowId: WORKFLOW_ID, loop: true, baseSha: 'base-after' },
      ],
      'the second Work runs on the new green base and may not answer base-moved again',
    );
    assert.equal(published.length, 1, 'one pull request, after the re-cut');
  } finally {
    await env.teardown();
  }
});

test('a re-cut whose second base check is refused ends refused, with no second Work and no pull request', async () => {
  env = await createTestEnv();
  try {
    let checks = 0;
    let works = 0;
    const { result } = await runReal({
      fixBaseCheck: async () => (++checks === 1 ? { kind: 'green', sha: 'base-before' } : { kind: 'refused', reason: 'the finding moved' }),
      fixWork: async () => {
        works++;
        return workResult({ kind: 'base-moved', base: 'base-before', head: 'base-after', overlap: ['a.md'], reason: 'moved', finalMessage: null });
      },
      fixPublish: async () => assert.fail('no pull request after a refusal'),
    });
    assert.equal(result?.outcome, 'refused');
    assert.equal(result?.reason, 'the finding moved');
    assert.equal(result?.recuts, 1);
    assert.equal(works, 1);
  } finally {
    await env.teardown();
  }
});
