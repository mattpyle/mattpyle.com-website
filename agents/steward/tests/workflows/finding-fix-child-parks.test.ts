import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CancelledFailure } from '@temporalio/activity';
import { Client, WorkflowFailedError } from '@temporalio/client';
import { findingStateQuery, findingWorkflow, requestFixUpdate, resumeUpdate, verdictUpdate, type FindingState, type FindingWorkflowResult } from '../../src/workflows/finding.js';
import { ASK, childStarts, E, env, NOTICE, noticed, parkedAtFix, PR1, run, until, untilDailyTimers, type Handle, type Scene, type Step } from '../helpers/finding-fix-child.js';
import { cancelRequested, quietRun } from '../helpers/run-events.js';
import { createLocalEnv } from '../helpers/test-env.js';
import { gate } from '../helpers/until.js';
import { settings } from '../helpers/verdict-measure.js';

async function untilWorking(m: { calls: string[] }, handle: Handle): Promise<FindingState> {
  const deadline = Date.now() + 60_000;
  while (!m.calls.includes('fixWork:hang')) {
    if (Date.now() > deadline) assert.fail('Work never started');
    await new Promise((r) => setTimeout(r, 50));
  }
  return await handle.query(findingStateQuery);
}

test('a fix park issues no command from the shared catch: the notice is the first activity after the child', async () => {
  const { m, out } = await run({ steps: ['fault'] }, async (_m, handle) => {
    const s = await until(handle, noticed, 'the fix park and its notice');
    const history = await handle.fetchHistory();
    await handle.terminate('test over');
    return { s, history };
  });
  assert.equal(out.s.parked?.kind, 'fix-failed');
  assert.equal(out.s.parked?.prUrl, null);
  assert.equal(out.s.lastFixError ?? null, null, 'the shared catch sets lastFixError; it never ran');
  assert.equal(out.s.parked?.noticeUrl, NOTICE);
  const events = out.history.events ?? [];
  const failed = events.findIndex((e) => e.eventType === E.EVENT_TYPE_CHILD_WORKFLOW_EXECUTION_FAILED);
  assert.ok(failed > 0, 'the child failed');
  const next = events.slice(failed).find((e) => e.eventType === E.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED);
  assert.equal(next?.activityTaskScheduledEventAttributes?.activityType?.name, 'openFixNotice');
  assert.equal(m.notices[0]!.kind, 'fix-failed');
  assert.equal(m.notices[0]!.attemptKey.endsWith('/1'), true);
});

const endings: { step: Step; kind: string; label: string }[] = [
  { step: 'checks-failed', kind: 'fix-checks-failed', label: 'checks-failed' },
  { step: 'refused', kind: 'fix-refused', label: 'refused' },
  { step: 'no-change', kind: 'fix-no-change', label: 'no-change' },
  { step: 'agent-failed', kind: 'fix-agent-failed', label: 'agent-failed' },
  { step: 'publish-refused', kind: 'fix-publish-refused', label: 'publish-refused' },
  { step: 'fault', kind: 'fix-failed', label: 'a failed child' },
  { step: 'base-red', kind: 'fix-base-red', label: 'base-red' },
];

for (const { step, kind, label } of endings) {
  test(`${label}: the run parks at fix with one notice, and no second child starts by itself in two days`, { timeout: 120_000 }, async () => {
    const { m, out } = await run({ steps: [step] }, async (mm, handle) => {
      if (step === 'base-red') await env.sleep('3 days');
      const s = await until(handle, parkedAtFix, 'the fix park');
      const before = mm.count('readFindingSettings');
      await env.sleep('2 days');
      const deadline = Date.now() + 20_000;
      while (mm.count('readFindingSettings') < before + 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      const after = await handle.query(findingStateQuery);
      const starts = await childStarts(handle);
      await handle.terminate('test over');
      return { s, after, starts };
    });
    assert.equal(out.s.parked?.kind, kind);
    assert.equal(out.starts, 1);
    assert.equal(out.after.step, 'parked');
    assert.equal(out.after.fixAttempts, 1);
    assert.equal(m.notices.length, 1, 'one notice');
    assert.equal(m.notices[0]!.kind, kind, 'the notice is of the park kind; fix-base-red gives the site its notice');
    assert.ok(m.count('readFindingSettings') >= 4, `the park read the settings once a day: ${m.count('readFindingSettings')} reads`);
  });
}

test('a terminated child parks with fix-failed and one notice, and starts no second child', { timeout: 120_000 }, async () => {
  const local = await createLocalEnv();
  try {
    const plain = new Client({ connection: local.connection, namespace: local.namespace });
    const { m, out } = await run(
      { steps: ['hang'] },
      async (mm, handle) => {
        const running = await untilWorking(mm, handle);
        await plain.workflow.getHandle(running.fixWorkflowId!).terminate('a person ended it');
        const s = await until(handle, noticed, 'the fix park and its notice');
        await untilDailyTimers(handle);
        const starts = await childStarts(handle);
        await handle.terminate('test over');
        return { s, starts };
      },
      { local },
    );
    assert.equal(out.s.parked?.kind, 'fix-failed');
    assert.match(out.s.parked?.reason ?? '', /terminated/i);
    assert.equal(out.starts, 1);
    assert.equal(m.notices.length, 1);
  } finally {
    await local.teardown();
  }
});

test('the fix park request-fix starts a new child, one notice for each attempt, and resume is refused there', async () => {
  const { m, out } = await run({ steps: ['checks-failed', 'no-change'] }, async (_m, handle) => {
    await until(handle, parkedAtFix, 'the first fix park');
    const resumed = await handle.executeUpdate(resumeUpdate, { args: [ASK] }).then(
      () => null,
      (err: Error) => String(err.cause ?? err),
    );
    await handle.executeUpdate(requestFixUpdate, { args: [ASK] });
    const second = await until(handle, (x) => noticed(x) && x.fixAttempts === 2, 'the second fix park and its notice');
    const starts = await childStarts(handle);
    return { resumed, second, starts };
  });
  assert.ok(out.resumed, 'resume is refused at fix');
  assert.equal(out.starts, 2);
  assert.equal(out.second.parked?.kind, 'fix-no-change');
  assert.equal(m.notices.length, 2, 'one notice for each attempt');
  assert.notEqual(m.notices[0]!.attemptKey, m.notices[1]!.attemptKey);
});

test('the fix park read fails, keeps its error, and a request-fix during the outage starts an attempt within minutes', async () => {
  const scene: Scene = { steps: ['no-change', 'branch'] };
  const { out } = await run(scene, async (m, handle) => {
    await until(handle, parkedAtFix, 'the fix park');
    m.calls.push('parked');
    scene.parkReadDown = true;
    await env.sleep('25 hours');
    const s = await until(handle, (x) => parkedAtFix(x) && Boolean(x.parked?.readError), 'the failed read');
    await handle.executeUpdate(requestFixUpdate, { args: [ASK] });
    const moved = await until(handle, (x) => x.step === 'waiting-merge', 'the second attempt');
    await handle.terminate('test over');
    return { s, moved };
  });
  assert.match(out.s.parked?.readError ?? '', /GitHub is down/);
  assert.equal(out.s.step, 'parked', 'the failed read opened no park of its own');
  assert.equal(out.moved.fixAttempts, 2);
});

test('the fix park closes the run when the daily read finds the file decided', async () => {
  const scene: Scene = { steps: ['refused'] };
  const { out } = await run(scene, async (_m, handle) => {
    await until(handle, parkedAtFix, 'the fix park');
    scene.now = settings({ autoFix: true, status: 'resolved' });
    return await env.client.workflow.getHandle<typeof findingWorkflow>(handle.workflowId).result();
  });
  const result = out as FindingWorkflowResult;
  assert.equal(result.outcome, 'closed');
  assert.match(result.note ?? '', /Closed at its fix park: the finding file says resolved\. Its notice .*issues\/701 is closed\./);
});

for (const how of ['the daily close', 'a rejection'] as const) {
  test(`a fix park after an earlier attempt's PR ends by ${how} with no PR in the result`, async () => {
    const scene: Scene = { steps: ['branch', 'no-change'], merges: ['closed'] };
    const { out } = await run(scene, async (_m, handle) => {
      await until(handle, (x) => x.step === 'waiting-fix' && x.fixClosedUnmerged === true, 'the wait after the close');
      await handle.executeUpdate(requestFixUpdate, { args: [ASK] });
      const s = await until(handle, (x) => parkedAtFix(x) && x.fixAttempts === 2, 'the fix park');
      if (how === 'a rejection') {
        await handle.executeUpdate(verdictUpdate, { args: [{ status: 'rejected', reason: 'Not worth a fix.', source: 'cli', at: '2026-12-05T11:00:00.000Z' }] });
      } else {
        scene.now = settings({ autoFix: true, status: 'rejected' });
      }
      const result = await env.client.workflow.getHandle<typeof findingWorkflow>(handle.workflowId).result();
      return { s, result };
    });
    assert.equal(out.s.prUrl, PR1, 'the state still names the earlier PR');
    assert.equal(out.s.parked?.prUrl, null);
    assert.equal(out.result.outcome, how === 'a rejection' ? 'rejected' : 'closed');
    assert.equal(out.result.prUrl, null, 'the result names no PR');
    assert.ok(!(out.result.note ?? '').includes(PR1), out.result.note);
  });
}

test('a notice that cannot be opened is kept as the park error, and the park waits', async () => {
  const { out } = await run({ steps: ['no-change'], noticeFails: 'UnprocessableRequest' }, async (_m, handle) => {
    const s = await until(handle, noticed, 'the fix park and its failed notice');
    await handle.terminate('test over');
    return s;
  });
  assert.match(out.parked?.noticeError ?? '', /GitHub refused the issue/);
  assert.equal(out.parked?.noticeUrl ?? null, null);
});

test('a cancel of the child alone parks the run with fix-cancelled and no notice', { timeout: 120_000 }, async () => {
  const local = await createLocalEnv();
  const cleanup = gate();
  try {
    const plain = new Client({ connection: local.connection, namespace: local.namespace });
    const { m, out } = await run(
      { steps: ['hang'], holdCleanup: cleanup },
      async (mm, handle) => {
        const running = await untilWorking(mm, handle);
        const child = plain.workflow.getHandle(running.fixWorkflowId!);
        await child.cancel();
        await cleanup.reached;
        await cancelRequested(child, 'fixWork');
        await quietRun(child, { held: ['fixWork'] });
        await quietRun(handle, { children: ['fixAttemptWorkflow'] });
        assert.equal((await handle.query(findingStateQuery)).step, 'fixing', 'the run waits for the clean-up');
        cleanup.open();
        const s = await until(handle, parkedAtFix, 'the fix park');
        await untilDailyTimers(handle);
        const starts = await childStarts(handle);
        await handle.terminate('test over');
        return { s, starts };
      },
      { local },
    );
    assert.equal(out.s.parked?.kind, 'fix-cancelled');
    assert.equal(out.s.parked?.noticeUrl ?? null, null);
    assert.equal(m.notices.length, 0, 'a person cancelled it: no notice');
    assert.deepEqual(m.order, ['cleaned up']);
    assert.equal(out.starts, 1);
  } finally {
    await local.teardown();
  }
});

test('a cancel of the run cancels the child after Work cleans up', { timeout: 120_000 }, async () => {
  const local = await createLocalEnv();
  const cleanup = gate();
  try {
    const plain = new Client({ connection: local.connection, namespace: local.namespace });
    const { m, out } = await run(
      { steps: ['hang'], holdCleanup: cleanup },
      async (mm, handle) => {
        const running = await untilWorking(mm, handle);
        await handle.cancel();
        await cleanup.reached;
        const child = plain.workflow.getHandle(running.fixWorkflowId!);
        await cancelRequested(child, 'fixWork');
        await quietRun(child, { held: ['fixWork'] });
        await quietRun(handle, { children: ['fixAttemptWorkflow'] });
        assert.equal((await handle.describe()).status.name, 'RUNNING', 'the run waits for the clean-up');
        cleanup.open();
        const error = await handle.result().then(
          () => undefined,
          (err: unknown) => err,
        );
        mm.order.push('run closed');
        return { error, childStatus: (await child.describe()).status.name, history: await handle.fetchHistory() };
      },
      { local },
    );
    assert.ok(out.error instanceof WorkflowFailedError && out.error.cause instanceof CancelledFailure, String(out.error));
    assert.equal(out.childStatus, 'CANCELLED');
    assert.deepEqual(m.order, ['cleaned up', 'run closed']);
    assert.equal(m.notices.length, 0);
    const types = (out.history.events ?? []).map((e) => e.eventType);
    const childCancelled = types.indexOf(E.EVENT_TYPE_CHILD_WORKFLOW_EXECUTION_CANCELED);
    assert.ok(childCancelled >= 0, 'the child ended cancelled');
    assert.ok(childCancelled < types.indexOf(E.EVENT_TYPE_WORKFLOW_EXECUTION_CANCELED), 'the run waited for it');
  } finally {
    await local.teardown();
  }
});

const REJECT = { status: 'rejected' as const, reason: 'Not worth a fix.', source: 'cli' as const, at: '2026-12-05T11:00:00.000Z' };

const refused = async (asked: Promise<unknown>): Promise<string> =>
  await asked.then(
    () => assert.fail('the request was accepted'),
    (err: Error) => String((err.cause as Error | undefined)?.message ?? err.message),
  );

test('a new attempt closes the notice before its child starts, and a second park has a notice of its own', async () => {
  const { m, out } = await run({ steps: ['checks-failed', 'no-change'] }, async (_m, handle) => {
    await until(handle, noticed, 'the first fix park');
    await handle.executeUpdate(requestFixUpdate, { args: [ASK] });
    const s = await until(handle, (x) => noticed(x) && x.fixAttempts === 2, 'the second fix park');
    await handle.terminate('test over');
    return s;
  });
  assert.deepEqual(m.noticeCloses.map((c) => c.cause), ['new-attempt']);
  const order = m.calls.filter((c) => /^(openFixNotice|closeFixNotice|fixBaseCheck)/.test(c));
  assert.deepEqual(order, ['fixBaseCheck:1', 'openFixNotice', 'closeFixNotice:new-attempt', 'fixBaseCheck:2', 'openFixNotice']);
  assert.match(out.noticeClose ?? '', /issues\/701 closed \(new-attempt\)/);
});

test('while a new attempt closes the notice, a second fix, a resume and a rejection are refused', async () => {
  const hold = gate();
  const { out } = await run({ steps: ['no-change', 'branch'], closeNotice: hold.pass }, async (_m, handle) => {
    await until(handle, noticed, 'the fix park');
    await handle.executeUpdate(requestFixUpdate, { args: [ASK] });
    await hold.reached;
    const answers = [
      await refused(handle.executeUpdate(requestFixUpdate, { args: [ASK] })),
      await refused(handle.executeUpdate(resumeUpdate, { args: [ASK] })),
      await refused(handle.executeUpdate(verdictUpdate, { args: [REJECT] })),
    ];
    hold.open();
    const s = await until(handle, (x) => x.step === 'waiting-merge', 'the second attempt');
    await handle.terminate('test over');
    return { answers, s };
  });
  assert.match(out.answers[0]!, /A fix is already asked for/);
  assert.match(out.answers[2]!, /A new fix attempt is already asked for/);
  assert.equal(out.s.fixAttempts, 2);
});

const runEndings = [
  { how: 'decided', status: 'COMPLETED', reject: /A verdict is already recorded: approved/ },
  { how: 'cancelled', status: 'CANCELLED', reject: /A verdict is already recorded: approved/ },
  { how: 'rejected', status: 'COMPLETED', reject: null },
] as const;

for (const { how, status, reject } of runEndings) {
  test(`${how}: the run is done before it closes the notice, so no request is accepted and lost`, async () => {
    const hold = gate();
    const scene: Scene = { steps: ['no-change'], closeNotice: hold.pass };
    const { m, out } = await run(scene, async (_m, handle) => {
      await until(handle, noticed, 'the fix park');
      if (how === 'rejected') await handle.executeUpdate(verdictUpdate, { args: [REJECT] });
      if (how === 'cancelled') await handle.cancel();
      if (how === 'decided') {
        scene.now = settings({ autoFix: true, status: 'resolved' });
        await untilDailyTimers(handle);
        await env.sleep('86402 seconds');
      }
      await hold.reached;
      const step = (await handle.query(findingStateQuery)).step;
      const fix = await refused(handle.executeUpdate(requestFixUpdate, { args: [ASK] }));
      const resumed = await refused(handle.executeUpdate(resumeUpdate, { args: [ASK] }));
      const rejecting = handle.executeUpdate(verdictUpdate, { args: [REJECT] });
      const rejected = reject ? await refused(rejecting) : (await rejecting).first;
      hold.open();
      await handle.result().catch(() => undefined);
      return { step, fix, resumed, rejected, status: (await handle.describe()).status.name };
    });
    assert.equal(out.step, 'done');
    assert.match(out.fix, how === 'rejected' ? /The verdict is rejected/ : /The run has ended\./);
    assert.match(out.resumed, /not parked/);
    if (reject) assert.match(String(out.rejected), reject);
    else assert.equal(out.rejected, false, 'a repeat of the rejection is answered, not lost');
    assert.equal(out.status, status);
    assert.deepEqual(m.noticeCloses.map((c) => c.cause), [how]);
  });
}

for (const how of ['new-attempt', 'rejected', 'decided', 'cancelled'] as const) {
  test(`a GitHub that keeps refusing the close never holds the run up: ${how}`, async () => {
    const scene: Scene = { steps: ['no-change', 'branch'], closeNotice: async () => { throw new Error('GitHub 503'); } };
    const { out } = await run(scene, async (_m, handle) => {
      await until(handle, noticed, 'the fix park');
      const ended = env.client.workflow.getHandle<typeof findingWorkflow>(handle.workflowId);
      if (how === 'new-attempt') {
        await handle.executeUpdate(requestFixUpdate, { args: [ASK] });
        await env.sleep('3 minutes');
        const s = await until(handle, (x) => x.step === 'waiting-merge', 'the second attempt');
        await handle.terminate('test over');
        return { s, note: null, history: null };
      }
      if (how === 'rejected') await handle.executeUpdate(verdictUpdate, { args: [REJECT] });
      if (how === 'cancelled') await handle.cancel();
      if (how === 'decided') scene.now = settings({ autoFix: true, status: 'resolved' });
      const note = await ended.result().then((r) => r.note ?? null, () => null);
      return { s: await handle.query(findingStateQuery), note, history: await handle.fetchHistory() };
    });
    assert.match(out.s.noticeClose ?? '', /^not closed \(.*GitHub 503/);
    if (how === 'decided') assert.match(out.note ?? '', /issues\/701 could not be closed\./);
    if (out.history) {
      const events = out.history.events ?? [];
      const at = (e: (typeof events)[number]) => Number(e.eventTime!.seconds);
      const close = events.find((e) => e.activityTaskScheduledEventAttributes?.activityType?.name === 'closeFixNotice')!;
      assert.ok(at(events.at(-1)!) - at(close) <= 125, `the close took ${at(events.at(-1)!) - at(close)} s of workflow time`);
    }
  });
}

test('a cancel while the notice is being opened waits for it, then closes it', { timeout: 120_000 }, async () => {
  const hold = gate();
  const local = await createLocalEnv();
  try {
    const { m, out } = await run({ steps: ['no-change'], holdNotice: hold }, async (mm, handle) => {
      await hold.reached;
      await handle.cancel();
      await cancelRequested(handle, 'openFixNotice');
      assert.equal(mm.noticeCloses.length, 0, 'the close waits for the notice');
      hold.open();
      await handle.result().catch(() => undefined);
      return (await handle.describe()).status.name;
    }, { local });
    assert.equal(out, 'CANCELLED');
    assert.deepEqual(m.noticeCloses.map((c) => c.cause), ['cancelled']);
  } finally {
    await local.teardown();
  }
});

test('a cancel during the retry delay of the notice ends the wait at once', { timeout: 120_000 }, async () => {
  const local = await createLocalEnv();
  try {
    const { m, out } = await run({ steps: ['no-change'], noticeRetryIn: '1 hour' }, async (_m, handle) => {
      const deadline = Date.now() + 60_000;
      for (;;) {
        const pending = (await handle.describe()).raw.pendingActivities ?? [];
        if (pending.some((a) => a.activityType?.name === 'openFixNotice' && a.lastFailure && a.attempt === 2)) break;
        if (Date.now() > deadline) assert.fail('the notice never waited for its retry');
        await new Promise((r) => setTimeout(r, 50));
      }
      const asked = Date.now();
      await handle.cancel();
      await handle.result().catch(() => undefined);
      return { ms: Date.now() - asked, status: (await handle.describe()).status.name };
    }, { local });
    assert.equal(out.status, 'CANCELLED');
    assert.ok(out.ms < 20_000, `${out.ms} ms`);
    assert.deepEqual(m.noticeCloses.map((c) => c.cause), ['cancelled']);
  } finally {
    await local.teardown();
  }
});
