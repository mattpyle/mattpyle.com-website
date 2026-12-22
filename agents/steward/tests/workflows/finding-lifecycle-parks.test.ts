import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationFailure, Context } from '@temporalio/activity';
import type { Duration } from '@temporalio/common';
import { bounded } from '../helpers/test-env.js';
import { admitted, assertOneTaskTook, quietRun } from '../helpers/run-events.js';
import { createFindingsWorkers } from '../helpers/findings-workers.js';
import { workflowBundle } from '../helpers/workflow-bundle.js';
import { settings, skipVerdictMeasure } from '../helpers/verdict-measure.js';
import {
  findingStateQuery,
  findingWorkflow,
  fixSignal,
  requestFixUpdate,
  resumeUpdate,
  verdictSignal,
  verdictUpdate,
  type FindingWorkflowResult,
} from '../../src/workflows/finding.js';
import type {
  AwaitProductionDeployInput,
  FixPrOutcome,
  ProductionDeploy,
  CommentOnFixPrInput,
  WriteFindingReturnedInput,
} from '../../src/activities/findings.js';
import { ResumeRefused, parkedRun, requestResume } from '../../src/lib/finding-resume.js';
import {
  useServer,
  FINDINGS,
  PR_1,
  PR_2,
  env,
  client,
  notYet,
  type Script,
  lifecycle,
  withWorkers,
  input,
  APPROVE,
  FIX,
  startApproved,
  merged,
  untilState,
} from '../helpers/finding-lifecycle.js';

useServer();

test('a returned write that fails non-retryably parks the run, where SDK 1.25.0 would have failed it', async () => {
  const mocks = lifecycle({
    merge: { [PR_1]: { openPolls: 0, outcome: { prUrl: PR_1, state: 'closed', mergeSha: null, at: '2026-10-13T19:00:00Z' } } },
  });
  mocks.findings.writeFindingReturned = async () => {
    throw ApplicationFailure.nonRetryable('sites/mattpyle-com/findings/x.md has no index line.', 'FindingMissing');
  };
  await withWorkers(mocks, async () => {
    const handle = await startApproved('returned-fails');
    const parked = await untilState(handle, (s) => s.step === 'parked', 'parked');
    assert.equal(parked.parked?.kind, 'error');
    assert.equal(parked.parked?.stage, 'returned');
    assert.match(parked.parked?.reason ?? '', /closed unmerged, and the finding was not written back to approved: .+has no index line\.\.?$/);
    assert.equal((await handle.describe()).status.name, 'RUNNING');
    await handle.terminate('test over');
  });
});

test('a returned write refused because the file was decided elsewhere ends the run closed', async () => {
  const mocks = lifecycle({
    merge: { [PR_1]: { openPolls: 0, outcome: { prUrl: PR_1, state: 'closed', mergeSha: null, at: '2026-10-13T19:00:00Z' } } },
  });
  let decided = false;
  mocks.findings.writeFindingReturned = async () => {
    decided = true;
    throw ApplicationFailure.nonRetryable('the finding is resolved, not fixing.', 'FindingMoved');
  };
  mocks.findings.readFindingSettings = async () => settings({ status: decided ? 'resolved' : 'approved' });
  const result = await withWorkers(mocks, async () => {
    const handle = await startApproved('returned-moved');
    return (await handle.result()) as FindingWorkflowResult;
  });
  assert.equal(result.outcome, 'closed');
  assert.match(result.note ?? '', /the finding file says resolved\.$/);
});

function returnedWrite(fail: (input: WriteFindingReturnedInput, call: number) => void) {
  const mocks = lifecycle({
    merge: { [PR_1]: { openPolls: 0, outcome: { prUrl: PR_1, state: 'closed', mergeSha: null, at: '2026-10-13T19:00:00Z' } } },
  });
  const attempts: (boolean | undefined)[] = [];
  let wrote = false;
  mocks.findings.writeFindingReturned = async (input: WriteFindingReturnedInput) => {
    attempts.push(input.retryAuth);
    fail(input, attempts.length);
    wrote = true;
    return { findingCommitSha: 'c-r1', indexCommitSha: 'c-r2', commitSha: 'c-r2' };
  };
  return { mocks, attempts, wrote: () => wrote };
}

async function writtenBack({ mocks, wrote }: ReturnType<typeof returnedWrite>, id: string, skip: Duration): Promise<void> {
  await withWorkers(mocks, async () => {
    const handle = await startApproved(id);
    await env.sleep(skip);
    const state = await untilState(handle, (s) => wrote() && s.step === 'waiting-fix', 'waiting-fix');
    assert.equal(state.parked ?? null, null);
    await handle.terminate('test over');
  });
  assert.equal(mocks.seen.comments.length, 0, 'nobody is told');
}

test('a returned write through an outage goes on retrying in the write itself and tells nobody', async () => {
  const run = returnedWrite((_input, call) => {
    if (call <= 6) throw notYet('GitHub answered 502.', 'GitHubUnavailable');
  });
  await writtenBack(run, 'returned-outage', '40 minutes');
  assert.deepEqual(run.attempts, [undefined, undefined, undefined, undefined, undefined, undefined, undefined]);
});

test('a returned write that meets a rejected credential goes on in the slow phase and tells nobody', async () => {
  const run = returnedWrite((input) => {
    if (!input.retryAuth) throw ApplicationFailure.nonRetryable('GitHub rejected the credential (401).', 'AuthError');
  });
  await writtenBack(run, 'returned-slow', '1 minute');
  assert.deepEqual(run.attempts, [undefined, true], 'the slow phase retries a rejected credential too');
});

test('a returned write still failing at its 7-day bound goes on in the slow phase', async () => {
  const run = returnedWrite((input) => {
    if (!input.retryAuth) throw notYet('GitHub answered 502.', 'GitHubUnavailable');
  });
  await writtenBack(run, 'returned-bound', '8 days');
  assert.equal(run.attempts.at(-1), true);
  assert.equal(run.attempts.filter((retryAuth) => retryAuth).length, 1);
  assert.ok(run.attempts.length > 600, `every quarter hour for 7 days, not ${run.attempts.length} attempts`);
});

test('a merge wait that fails for good parks at merge: a fix is refused with the reason, and resume waits on the merge again', async () => {
  const mocks = lifecycle({
    merge: { [PR_1]: { openPolls: 0, outcome: merged(PR_1, 'm1') } },
    deploys: [[{ id: 2, sha: 'm1', state: 'success' }]],
  });
  const merge = mocks.findings.awaitFixPrMerge as unknown as (prUrl: string) => Promise<FixPrOutcome>;
  let gone = true;
  mocks.findings.awaitFixPrMerge = async (prUrl: string) => {
    if (gone) throw ApplicationFailure.nonRetryable(`${prUrl} answered 404.`, 'NotFound');
    return merge(prUrl);
  };
  const result = await withWorkers(mocks, async () => {
    const handle = await startApproved('merge-fails');
    const parked = await untilState(handle, (s) => s.step === 'parked', 'parked');
    assert.equal(parked.parked?.stage, 'merge');
    assert.match(parked.parked?.moves ?? '', /waits on the merge again\.$/);
    await assert.rejects(
      handle.executeUpdate(requestFixUpdate, { args: [{ source: 'cli', at: '2026-10-14T09:00:00Z' }] }),
      (err: Error) => /is not merged and may still be open: close it, then send resume/.test(String((err as { cause?: Error }).cause?.message ?? err.message)),
    );
    gone = false;
    await handle.executeUpdate(resumeUpdate, { args: [{ source: 'cli', at: '2026-10-14T09:05:00Z' }] });
    return (await handle.result()) as FindingWorkflowResult;
  });
  assert.equal(result.outcome, 'resolved');
});

test('the Updates refuse a run that is not parked, each with its reason', async () => {
  const mocks = lifecycle({ merge: {} });
  await withWorkers(mocks, async () => {
    const handle = await client.workflow.start(findingWorkflow, {
      workflowId: 'finding/mattpyle-com/lifecycle-not-parked',
      taskQueue: FINDINGS,
      args: [input('not-parked')],
    });
    const why = (err: unknown) => String((err as { cause?: Error }).cause?.message ?? (err as Error).message);
    await assert.rejects(handle.executeUpdate(resumeUpdate, { args: [{ source: 'cli', at: '2026-10-14T09:00:00Z' }] }), (err) =>
      /^The run is not parked: it is at waiting-verdict\.$/.test(why(err)),
    );
    await assert.rejects(handle.executeUpdate(requestFixUpdate, { args: [{ source: 'cli', at: '2026-10-14T09:00:00Z' }] }), (err) =>
      /^The run has no verdict yet: approve the finding first\.$/.test(why(err)),
    );
    assert.equal(await parkedRun(client, 'mattpyle-com', 'lifecycle-not-parked'), null);
    await assert.rejects(
      requestResume(client, 'mattpyle-com', 'lifecycle-not-parked', '2026-10-14T09:00:00Z'),
      (err) => err instanceof ResumeRefused && err.message === 'Steward did not resume lifecycle-not-parked: The run is not parked: it is at waiting-verdict.',
    );
    await handle.terminate('test over');
  });
});

function parksAtVerify(): Script {
  return {
    merge: { [PR_1]: { openPolls: 0, outcome: merged(PR_1, 'm1') }, [PR_2]: { openPolls: 0, outcome: merged(PR_2, 'm2') } },
    deploys: [[{ id: 2, sha: 'm1', state: 'success' }], [{ id: 3, sha: 'm2', state: 'success' }]],
    passes: false,
  };
}

test('a parked run takes a rejected verdict: it writes it and ends rejected, and a repeated approval changes nothing', async () => {
  const mocks = lifecycle(parksAtVerify());
  const written: string[] = [];
  mocks.findings.writeFindingVerdict = async (input: { status: string }) => {
    written.push(input.status);
    return { findingCommitSha: 'c-v1', indexCommitSha: `c-${input.status}`, commitSha: `c-${input.status}` };
  };
  const result = await withWorkers(mocks, async () => {
    const handle = await startApproved('reject-parked');
    await untilState(handle, (s) => s.step === 'parked', 'parked');
    const again = await handle.executeUpdate(verdictUpdate, { args: [APPROVE] });
    assert.equal(again.first, false, 'a repeated approval is answered with the first');
    assert.equal((await handle.query(findingStateQuery)).step, 'parked', 'and the run stays parked');
    const rejected = await handle.executeUpdate(verdictUpdate, {
      args: [{ status: 'rejected', reason: 'Not worth a second fix.', source: 'cli', at: '2026-10-14T09:00:00Z' }],
    });
    assert.equal(rejected.first, true);
    assert.equal(rejected.verdict.status, 'rejected');
    assert.equal(rejected.commitSha, 'c-rejected', 'the Update answers after the write');
    return (await handle.result()) as FindingWorkflowResult;
  });
  assert.equal(result.outcome, 'rejected');
  assert.equal(result.verdict.status, 'rejected');
  assert.deepEqual(written, ['approved', 'rejected']);
  assert.equal(mocks.calls.filter((c) => c === 'fixBaseCheck').length, 1);
});

const refusalOf = (err: unknown) => String((err as { cause?: Error }).cause?.message ?? (err as Error).message);

test('the other verdict is still refused away from a park', async () => {
  const mocks = lifecycle({ merge: {} });
  await withWorkers(mocks, async () => {
    const handle = await startApproved('reject-not-parked');
    await untilState(handle, (s) => s.step === 'waiting-merge' || s.step === 'fixing' || s.step === 'waiting-slot', 'past the verdict');
    await assert.rejects(
      handle.executeUpdate(verdictUpdate, { args: [{ status: 'rejected', reason: 'No.', source: 'cli', at: '2026-10-14T09:00:00Z' }] }),
      (err) => /^A verdict is already recorded: approved \(source cli\)\.$/.test(refusalOf(err)),
    );
    await handle.terminate('test over');
  });
});

test('a run cancelled while parked ends cancelled, with its slot already given back', async () => {
  const mocks = lifecycle(parksAtVerify());
  const status = await withWorkers(mocks, async () => {
    const handle = await startApproved('cancel-parked');
    await untilState(handle, (s) => s.step === 'parked', 'parked');
    await handle.cancel();
    await assert.rejects(handle.result());
    return (await handle.describe()).status.name;
  });
  assert.equal(status, 'CANCELLED');
});

test('request-fix sent while the run measures at its verdict waits, and takes the fix once the run waits for one', async () => {
  const mocks = lifecycle({ merge: {} });
  let release!: () => void;
  const measured = new Promise<void>((resolve) => (release = resolve));
  const worker = await createFindingsWorkers({
    connection: env.nativeConnection,
    workflowBundle: await workflowBundle(),
    activities: {
      ...skipVerdictMeasure(mocks.findings),
      runFindingChecks: async () => {
        await measured;
        throw ApplicationFailure.nonRetryable('not measured in this test', 'VerifyCheckBroken');
      },
    },
    taskQueue: FINDINGS,
  });
  await worker.runUntil(
    bounded(
      (async () => {
        const handle = await client.workflow.start(findingWorkflow, {
          workflowId: 'finding/mattpyle-com/lifecycle-fix-while-measuring',
          taskQueue: FINDINGS,
          args: [input('fix-while-measuring')],
        });
        await handle.signal(verdictSignal, APPROVE);
        await untilState(handle, (s) => s.step === 'measuring', 'measuring');
        const taken = handle.executeUpdate(requestFixUpdate, { args: [{ source: 'cli', at: '2026-10-14T09:00:00Z' }] });
        release();
        assert.equal((await taken).attempt, 1);
        await untilState(handle, (s) => (s.fixAttempts ?? 0) === 1, 'the attempt started');
        await handle.terminate('test over');
      })(),
    ),
  );
});

test('a park comment that failed is posted at the next park of its kind, and one that was posted is not repeated', async () => {
  const mocks = lifecycle(parksAtVerify());
  let comments = 0;
  mocks.findings.commentOnFixPr = async (input: CommentOnFixPrInput) => {
    comments++;
    if (comments === 1) throw ApplicationFailure.nonRetryable('GitHub rejected the credential (401).', 'AuthError');
    mocks.seen.comments.push(input);
    return { posted: true };
  };
  await withWorkers(mocks, async () => {
    const handle = await startApproved('comment-retry');
    const first = await untilState(handle, (s) => s.step === 'parked' && Boolean(s.parked?.commentError), 'parked, the comment failed');
    assert.match(first.parked?.commentError ?? '', /401/);
    await handle.executeUpdate(resumeUpdate, { args: [{ source: 'cli', at: '2026-10-14T09:00:00Z' }] });
    await untilState(handle, (s) => s.step === 'parked' && comments === 2, 'parked again, the comment posted');
    await handle.executeUpdate(resumeUpdate, { args: [{ source: 'cli', at: '2026-10-14T09:05:00Z' }] });
    await untilState(
      handle,
      (s) => s.step === 'parked' && mocks.calls.filter((c) => c === 'writeFindingVerification:reopened').length === 3,
      'parked a third time',
    );
    await quietRun(handle);
    await handle.terminate('test over');
  });
  assert.equal(comments, 2, 'tried twice, posted once');
  assert.equal(mocks.seen.comments.length, 1);
});

test('a deploy wait that ran out and then failed for good parks; a new attempt leaves no wait note or memo line behind', async () => {
  const script = parksAtVerify();
  script.deploys = [[{ id: 1, sha: 'old', state: 'success' }]];
  script.passes = true;
  const mocks = lifecycle(script);
  const deploy = mocks.findings.awaitProductionDeploy as unknown as (input: AwaitProductionDeployInput) => Promise<ProductionDeploy>;
  mocks.findings.awaitProductionDeploy = async (input: AwaitProductionDeployInput) => {
    if (input.mergeSha === 'm2') return { liveSha: 'm2', deploymentId: 3 };
    if (Context.current().info.attempt === 1 && mocks.deployPolls() > 0) throw ApplicationFailure.nonRetryable('GitHub answered 404.', 'NotFound');
    return deploy(input);
  };
  const result = await withWorkers(mocks, async () => {
    const handle = await startApproved('wait-note');
    await untilState(handle, (s) => s.step === 'waiting-deploy', 'waiting-deploy');
    await env.sleep('25 hours');
    const parked = await untilState(handle, (s) => s.step === 'parked', 'parked');
    assert.equal(parked.parked?.stage, 'deploy');
    assert.match(parked.waitNote ?? '', /within 24 hours of the merge/, 'the wait it parked in is still past its bound');
    await handle.executeUpdate(requestFixUpdate, { args: [{ source: 'cli', at: '2026-10-15T09:00:00Z' }] });
    const next = await untilState(handle, (s) => (s.fixAttempts ?? 0) === 2, 'the second attempt');
    assert.equal(next.waitNote ?? null, null, 'no wait note in the new attempt');
    assert.equal(((await handle.describe()).memo as Record<string, unknown> | undefined)?.waitsFor, undefined, 'nor a memo line');
    return (await handle.result()) as FindingWorkflowResult;
  });
  assert.equal(result.outcome, 'resolved');
  assert.equal(result.fixAttempts, 2);
});

test('resume and request-fix sent to one park in the same workflow task: one is accepted, the other refused with why', async () => {
  const mocks = lifecycle(parksAtVerify());
  const bundle = await workflowBundle();
  const worker = () =>
    createFindingsWorkers({ connection: env.nativeConnection, workflowBundle: bundle, activities: skipVerdictMeasure(mocks.findings), taskQueue: FINDINGS, maxCachedWorkflows: 0 });
  const id = 'finding/mattpyle-com/lifecycle-two-updates';
  const handle = client.workflow.getHandle(id);
  const parked = await (await worker()).runUntil(
    bounded(
      (async () => {
        await client.workflow.start(findingWorkflow, { workflowId: id, taskQueue: FINDINGS, args: [input('two-updates')] });
        await handle.signal(verdictSignal, APPROVE);
        await handle.signal(fixSignal, FIX);
        await untilState(handle, (s) => s.step === 'parked', 'parked');
        return await quietRun(handle);
      })(),
    ),
  );
  const sent = [
    handle.executeUpdate(resumeUpdate, { args: [{ source: 'console', at: '2026-10-14T09:00:00Z' }], updateId: 'two-updates-resume' }),
    handle.executeUpdate(requestFixUpdate, { args: [{ source: 'cli', at: '2026-10-14T09:00:00Z' }], updateId: 'two-updates-fix' }),
  ];
  for (const one of sent) one.catch(() => undefined);
  await admitted(client, id, ['two-updates-resume', 'two-updates-fix']);
  const settled = await (await worker()).runUntil(
    bounded(
      (async () => {
        const out = await Promise.allSettled(sent);
        const after = (await handle.fetchHistory()).events ?? [];
        assertOneTaskTook(after, parked.length, after.findLastIndex((e) => e.workflowExecutionUpdateAcceptedEventAttributes), 'the two Updates');
        await handle.terminate('test over');
        return out;
      })(),
    ),
  );
  const accepted = settled.filter((s) => s.status === 'fulfilled');
  const refused = settled.filter((s): s is PromiseRejectedResult => s.status === 'rejected');
  assert.equal(accepted.length, 1, 'one accepted');
  assert.equal(refused.length, 1, 'one refused');
  assert.match(refusalOf(refused[0].reason), /^(A resume is already asked for: the run runs its stage again first\.|A new fix attempt is already asked for\.)$/);
});
