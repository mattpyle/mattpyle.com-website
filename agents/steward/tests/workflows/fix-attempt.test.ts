import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { ApplicationFailure, CancelledFailure, Context } from '@temporalio/activity';
import { Client, WorkflowFailedError } from '@temporalio/client';
import proto from '@temporalio/proto';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { ActivityCancellationType } from '@temporalio/workflow';
import { QUEUE_FINDINGS, QUEUE_FIX } from '../../src/config.js';
import { WORK_FAULT_TYPES, type FixPublishInput, type FixWorkInput, type FixWorkResult, type WorkOutcome } from '../../src/activities/fix-attempt.js';
import {
  FIX_PUBLISH_FAST_OPTIONS,
  FIX_PUBLISH_SLOW_OPTIONS,
  FIX_WORK_OPTIONS,
  type FixAttemptResult,
} from '../../src/workflows/fix-attempt.js';
import { bounded, createLocalEnv, createTestEnv } from '../helpers/test-env.js';
import { workflowBundle } from '../helpers/workflow-bundle.js';

/**
 * `fixAttemptWorkflow` (STW-756): Work, then Publish.
 *
 * The real workflow runs on the time-skipping server for the endings, the
 * retry rules and Publish's two phases. The stub (`tests/helpers/fix-attempt-stub.ts`)
 * runs the same body on a real dev server, with a three-second heartbeat
 * timeout, for the two cases that need wall time: a heartbeat timeout that
 * gets Work a second attempt, and a cancel that waits for Work's cleanup.
 */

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

type Activities = {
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
  assert.deepEqual([...FIX_WORK_OPTIONS.retry.nonRetryableErrorTypes].sort(), [...WORK_FAULT_TYPES].sort(), 'the workflow names every fault Work raises');
  assert.equal(FIX_PUBLISH_FAST_OPTIONS.taskQueue, QUEUE_FINDINGS);
  assert.deepEqual(FIX_PUBLISH_FAST_OPTIONS.retry, { initialInterval: '1 second', backoffCoefficient: 2, maximumInterval: '30 seconds', maximumAttempts: 8 });
  assert.equal(FIX_PUBLISH_SLOW_OPTIONS.taskQueue, QUEUE_FINDINGS);
  assert.deepEqual(FIX_PUBLISH_SLOW_OPTIONS.retry, { initialInterval: '10 minutes', backoffCoefficient: 1 });
  assert.ok(!('maximumAttempts' in FIX_PUBLISH_SLOW_OPTIONS.retry), 'the slow phase has no limit on attempts');
});

// ---------------------------------------------------------------------------
// The real workflow, on the time-skipping server
// ---------------------------------------------------------------------------

let env: TestWorkflowEnvironment;

async function runReal(activities: Activities) {
  // One worker per queue the workflow names: the fix queue for Work, the findings queue for the workflow and Publish.
  const bundle = await workflowBundle();
  const findings = await Worker.create({
    connection: env.nativeConnection,
    taskQueue: QUEUE_FINDINGS,
    workflowBundle: bundle,
    activities: { fixPublish: activities.fixPublish },
  });
  const fix = await Worker.create({ connection: env.nativeConnection, taskQueue: QUEUE_FIX, activities: { fixWork: activities.fixWork } });
  return fix.runUntil(
    findings.runUntil(
      bounded(
        env.client.workflow
          .execute('fixAttemptWorkflow', { taskQueue: QUEUE_FINDINGS, workflowId: WORKFLOW_ID, args: [INPUT] })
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
    assert.deepEqual(inputs, [{ ...INPUT, workflowId: WORKFLOW_ID, loop: true }], 'with no proof flag, Work is told it is the loop\'s fixer');
    assert.deepEqual(published, [{ branch: BRANCH, pr: { title: 'Proof: t', body: 'b' } }]);
  } finally {
    await env.teardown();
  }
});

/** The commands a run issued, as its history shows them: each event's type, and each scheduled activity's name, queue and policy. */
function commandsOf(history: { events?: proto.temporal.api.history.v1.IHistoryEvent[] | null }): string[] {
  return (history.events ?? []).map((event) => {
    const type = proto.temporal.api.enums.v1.EventType[event.eventType ?? 0];
    const scheduled = event.activityTaskScheduledEventAttributes;
    if (!scheduled) return type;
    const retry = scheduled.retryPolicy;
    return `${type} ${scheduled.activityType?.name} on ${scheduled.taskQueue?.name} start-to-close ${scheduled.startToCloseTimeout?.seconds} heartbeat ${scheduled.heartbeatTimeout?.seconds} attempts ${retry?.maximumAttempts}`;
  });
}

test('both modes issue the same commands: the proof flag changes what the two activities are told, and nothing else', async () => {
  env = await createTestEnv();
  try {
    const inputs: FixWorkInput[] = [];
    const bundle = await workflowBundle();
    const findings = await Worker.create({
      connection: env.nativeConnection,
      taskQueue: QUEUE_FINDINGS,
      workflowBundle: bundle,
      activities: { fixPublish: async () => ({ prUrl: PR_URL }) },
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
      env.client.workflow.execute('fixAttemptWorkflow', { taskQueue: QUEUE_FINDINGS, workflowId, args: [args] });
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
    assert.ok(proof.some((line) => line.startsWith('EVENT_TYPE_ACTIVITY_TASK_SCHEDULED fixWork on steward-fix')), proof.join('\n'));
    assert.ok(proof.some((line) => line.startsWith('EVENT_TYPE_ACTIVITY_TASK_SCHEDULED fixPublish on steward-findings')), proof.join('\n'));

    // What the mode changes is Work's input alone.
    const byId = (id: string) => inputs.find((input) => input.workflowId === id);
    assert.deepEqual(byId(proofId), { ...INPUT, workflowId: proofId }, 'a proof run sends Work no loop flag, so Work behaves as it did');
    assert.deepEqual(byId(loopId), { ...INPUT, workflowId: loopId, loop: true });
    assert.deepEqual(byId(afterId), { ...INPUT, workflowId: afterId, loop: true, afterPr: earlier });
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
        // Thrown retryable on purpose: the workflow's own policy names the type.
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

// ---------------------------------------------------------------------------
// The stub, on a real dev server: the heartbeat timeout and the cancel
// ---------------------------------------------------------------------------

const STUB_QUEUE = 'fix-attempt-stub';
const stubPath = fileURLToPath(new URL('../helpers/fix-attempt-stub.ts', import.meta.url));

test('a heartbeat timeout gets Work a second attempt, and the run ends in one pull request', async () => {
  const local = await createLocalEnv();
  try {
    const client = new Client({ connection: local.connection, namespace: local.namespace });
    const attempts: number[] = [];
    let publishes = 0;
    let release!: () => void;
    const dead = new Promise<void>((resolve) => (release = resolve));
    const worker = await Worker.create({
      connection: local.nativeConnection,
      taskQueue: STUB_QUEUE,
      workflowsPath: stubPath,
      activities: {
        fixWork: async () => {
          const ctx = Context.current();
          attempts.push(ctx.info.attempt);
          if (ctx.info.attempt === 1) {
            // A worker that died: one beat, then neither a beat nor a return.
            ctx.heartbeat({ part: 'agent', step: 'claude -p: starting' });
            await dead;
            throw new Error('released at the end of the test');
          }
          return workResult(BRANCH_OUTCOME);
        },
        fixPublish: async () => {
          publishes += 1;
          return { prUrl: PR_URL };
        },
      },
    });
    const { result, history } = await worker.runUntil(
      bounded(
        (async () => {
          try {
            const handle = await client.workflow.start('fixAttemptStub', { workflowId: WORKFLOW_ID, taskQueue: STUB_QUEUE, args: [INPUT] });
            return { result: (await handle.result()) as FixAttemptResult, history: await handle.fetchHistory() };
          } finally {
            release();
          }
        })(),
      ),
    );
    assert.equal(result.outcome, 'pull-request');
    assert.deepEqual(attempts, [1, 2]);
    assert.equal(publishes, 1);
    const started = history.events?.find((event) => event.activityTaskStartedEventAttributes)?.activityTaskStartedEventAttributes;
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
            // Work's cleanup, which takes a moment, before it ends cancelled.
            await new Promise((resolve) => setTimeout(resolve, 500));
            order.push('cleaned up');
            throw err instanceof CancelledFailure ? err : new CancelledFailure('cancelled');
          } finally {
            clearInterval(beating);
          }
        },
        fixPublish: async () => ({ prUrl: PR_URL }),
      },
    });
    const outcome = await worker.runUntil(
      bounded(
        (async () => {
          const handle = await client.workflow.start('fixAttemptStub', { workflowId: WORKFLOW_ID, taskQueue: STUB_QUEUE, args: [INPUT] });
          await started;
          await handle.cancel();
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
