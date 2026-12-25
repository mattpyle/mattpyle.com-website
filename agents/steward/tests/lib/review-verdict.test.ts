import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client, WorkflowUpdateFailedError } from '@temporalio/client';
import { createLocalEnv } from '../helpers/test-env.js';
import { describeVerdictSend, sendReviewVerdict, verdictUpdateId, type VerdictSend } from '../../src/lib/review-verdict.js';
import { reviewPost } from '../../src/workflows/review-post.js';
import type { ReviewStateResult, ReviewVerdictOutcome } from '../../src/lib/report.js';

interface FakeCalls {
  handles: Array<{ workflowId: string; runId?: string }>;
  updates: Array<{ name: string; updateId?: string; args?: unknown[] }>;
  signals: string[];
}

function fakeClient(opts: {
  state?: Partial<ReviewStateResult> | 'hang';
  accept?: 'hang' | Error | { result: Promise<ReviewVerdictOutcome> };
}): { client: Client; calls: FakeCalls } {
  const calls: FakeCalls = { handles: [], updates: [], signals: [] };
  const never = new Promise<never>(() => undefined);
  const client = {
    workflow: {
      getHandle(workflowId: string, runId?: string) {
        calls.handles.push({ workflowId, runId });
        return {
          query: async () => {
            if (opts.state === 'hang') return never;
            return { state: 'awaiting_verdict', runId: 'run-7', decisions: 2, ...opts.state };
          },
          startUpdate: async (def: { name: string }, options: { updateId?: string; args?: unknown[] }) => {
            calls.updates.push({ name: def.name, updateId: options.updateId, args: options.args });
            if (opts.accept === 'hang') return never;
            if (opts.accept instanceof Error) throw opts.accept;
            const accepted = opts.accept ?? { result: Promise.resolve({ accepted: true, state: 'approved' } as ReviewVerdictOutcome) };
            return { result: () => accepted.result };
          },
          signal: async (name: unknown) => {
            calls.signals.push(String((name as { name?: string })?.name ?? name));
          },
        };
      },
    },
  } as unknown as Client;
  return { client, calls };
}

const QUICK = { acceptMs: 300, resultMs: 300 };

test('the Update ID is the verb, the run and the count of decisions the loop has consumed', () => {
  assert.equal(verdictUpdateId('approve', { runId: 'run-7', decisions: 2 }), 'approve-run-7-2');
  assert.equal(verdictUpdateId('rereview', { runId: 'run-7', decisions: undefined }), 'rereview-run-7-0');
});

test('a verdict goes to a handle pinned to the run the query read, with that ID', async () => {
  const { client, calls } = fakeClient({});
  const send = await sendReviewVerdict(client, 'steward-review-writing-x', { verb: 'approve', force: true, publish: true }, QUICK);
  assert.equal(send.kind, 'answered');
  assert.deepEqual(calls.handles, [
    { workflowId: 'steward-review-writing-x', runId: undefined },
    { workflowId: 'steward-review-writing-x', runId: 'run-7' },
  ]);
  assert.deepEqual(calls.updates, [{ name: 'approveReview', updateId: 'approve-run-7-2', args: [true, true] }]);
});

test('a send the worker never accepts stops at the deadline, says the worker is not polling, and sends no signal', async () => {
  const { client, calls } = fakeClient({ accept: 'hang' });
  const started = Date.now();
  const send = await sendReviewVerdict(client, 'wf', { verb: 'reject', reason: 'no' }, QUICK);
  assert.deepEqual(send, { kind: 'not-polling', updateId: 'reject-run-7-2' });
  assert.ok(Date.now() - started < 5_000);
  assert.deepEqual(calls.signals, [], 'a timed-out Update can still arrive, so a signal would deliver the verdict twice');
});

test('a query the worker never answers counts against the same deadline', async () => {
  const { client, calls } = fakeClient({ state: 'hang' });
  const send = await sendReviewVerdict(client, 'wf', { verb: 'rereview' }, QUICK);
  assert.deepEqual(send, { kind: 'not-polling', updateId: null });
  assert.deepEqual(calls.updates, []);
  assert.deepEqual(calls.signals, []);
});

test('an accepted verdict that outlasts its result deadline is reported as still running, with no signal', async () => {
  const { client, calls } = fakeClient({ accept: { result: new Promise<never>(() => undefined) } });
  const send = await sendReviewVerdict(client, 'wf', { verb: 'approve', force: false, publish: true }, QUICK);
  assert.deepEqual(send, { kind: 'still-running', updateId: 'approve-run-7-2' });
  assert.deepEqual(calls.signals, []);
});

test('a validator refusal comes back with its reason', async () => {
  const { client } = fakeClient({ accept: new WorkflowUpdateFailedError('Update rejected', new Error('The checks are still running.')) });
  const send = await sendReviewVerdict(client, 'wf', { verb: 'apply', ids: ['patch-1'] }, QUICK);
  assert.deepEqual(send, { kind: 'refused', updateId: 'apply-run-7-2', reason: 'The checks are still running.' });
});

test('a worker that predates the Updates is named, and nothing falls back to a signal', async () => {
  const noRunId = fakeClient({ state: { runId: undefined } });
  assert.equal((await sendReviewVerdict(noRunId.client, 'wf', { verb: 'rereview' }, QUICK)).kind, 'older-worker');

  const unknown = fakeClient({
    accept: new WorkflowUpdateFailedError('Update rejected', new Error('No registered handler for update: approveReview')),
  });
  const send = await sendReviewVerdict(unknown.client, 'wf', { verb: 'approve', force: false, publish: true }, QUICK);
  assert.equal(send.kind, 'older-worker');
  assert.deepEqual(unknown.calls.signals, []);
});

test('the not-polling message sends the person to steward up and status, and never says the server holds the verdict', () => {
  const { lines, ok } = describeVerdictSend({ kind: 'not-polling', updateId: 'approve-run-7-2' }, 'my-post');
  const text = lines.join('\n');
  assert.equal(ok, false);
  assert.match(text, /not polling steward-light/);
  assert.match(text, /`steward up`/);
  assert.match(text, /`steward status my-post`/);
  assert.match(text, /send the verdict again/);
  assert.doesNotMatch(text, /left with the server|server holds|queued on the server/i);
});

test('an answered verdict prints its state, its reason and its pull request', () => {
  const send: VerdictSend = {
    kind: 'answered',
    updateId: 'approve-run-7-2',
    outcome: { accepted: true, state: 'waiting_for_merge', prUrl: 'https://github.com/o/r/pull/9' },
  };
  const { lines, ok } = describeVerdictSend(send, 'my-post');
  assert.equal(ok, true);
  assert.match(lines.join('\n'), /accepted: the review is waiting_for_merge[\s\S]*pull\/9/);
});

test('against a real server with no worker polling, the send stops at its deadline and records no signal', async () => {
  const env = await createLocalEnv();
  try {
    const client = new Client({ connection: env.connection });
    const handle = await client.workflow.start(reviewPost, {
      workflowId: 'wf-no-worker',
      taskQueue: 'steward-light-nobody',
      args: [{ slug: 'fixture-post', collection: 'writing' as const, skipBuildAudit: true }],
    });
    const send = await sendReviewVerdict(client, 'wf-no-worker', { verb: 'approve', force: false, publish: true }, { acceptMs: 1_500, resultMs: 1_500 });
    assert.equal(send.kind, 'not-polling');
    const history = await handle.fetchHistory();
    assert.ok(!(history.events ?? []).some((e) => e.workflowExecutionSignaledEventAttributes), 'no signal was sent');
    await handle.terminate('test over');
  } finally {
    await env.teardown();
  }
});
