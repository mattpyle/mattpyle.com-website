import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationFailure } from '@temporalio/activity';
import { bounded } from '../helpers/test-env.js';
import { settings } from '../helpers/verdict-measure.js';
import {
  findingStateQuery,
  findingWorkflow,
  fixSignal,
  requestFixUpdate,
  verdictSignal,
  type FindingWorkflowResult,
} from '../../src/workflows/finding.js';
import type { RunFindingChecksInput } from '../../src/activities/verify-finding.js';
import { DEFECT_KEY } from '../helpers/finding-fixtures.js';
import {
  useServer,
  FINDINGS,
  SITE_REPO,
  PR_1,
  PR_2,
  PREVIEW,
  env,
  client,
  skipResult,
  type Script,
  lifecycle,
  withWorkers,
  input,
  APPROVE,
  FIX,
  startApproved,
  merged,
  untilState,
  untilRecorded,
} from '../helpers/finding-lifecycle.js';

useServer();

test('merged, deployed and every check passes: resolved, with one execution carrying the whole path', async () => {
  const mocks = lifecycle({
    merge: { [PR_1]: { openPolls: 3, outcome: merged(PR_1, 'm1') } },
    deploys: [[{ id: 1, sha: 'old', state: 'success' }], [{ id: 2, sha: 'm1', state: 'success' }]],
  });
  let childQueues: (string | null | undefined)[] = [];
  const result = (await withWorkers(mocks, async () => {
    const handle = await startApproved('resolved');
    const done = await skipResult(handle);
    const history = await handle.fetchHistory();
    childQueues = (history.events ?? [])
      .map((e) => e.startChildWorkflowExecutionInitiatedEventAttributes)
      .filter(Boolean)
      .map((child) => child?.taskQueue?.name);
    return done;
  })) as FindingWorkflowResult;

  assert.deepEqual(childQueues, [FINDINGS, FINDINGS], 'the fix child and the verify child start on steward-findings');
  assert.equal(result.outcome, 'resolved');
  assert.equal(result.prUrl, PR_1);
  assert.equal(result.mergeSha, 'm1');
  assert.equal(result.liveSha, 'm1');
  assert.equal(result.fixAttempts, 1);
  assert.match(result.verifyWorkflowId ?? '', new RegExp(`^verify/mattpyle-com/${DEFECT_KEY}/`));
  assert.equal(mocks.mergePolls()[PR_1], 4, 'three open polls, then the merge');
  assert.equal(mocks.deployPolls(), 2, 'the old deploy, then the merge commit');
  assert.deepEqual(mocks.seen.deploy[0], { repo: SITE_REPO, mergeSha: 'm1', environment: 'Production' });
  assert.deepEqual(mocks.seen.children[0], { repo: 'mattpyle/argus', site: 'mattpyle-com', key: DEFECT_KEY, loop: true });
  assert.deepEqual(mocks.calls, [
    'writeFindingVerdict',
    'readFinding',
    'readVerifyBlock',
    'fixBaseCheck',
    'fixWork',
    'fixPublish',
    'writeFindingFix',
    'readFinding',
    'readVerifyBlock',
    'awaitPrPreview',
    'runFindingChecks',
    'reportPreviewChecks',
    'awaitFixPrMerge:merged',
    'awaitProductionDeploy:m1',
    'readFinding',
    'readFixPr',
    'readVerifyBlock',
    'runFindingChecks',
    'writeFindingVerification:resolved',
  ]);
  assert.deepEqual(mocks.seen.previews, [{ prUrl: PR_1, environment: 'Preview' }]);
  assert.equal(mocks.seen.previewRuns[0].previewOrigin, PREVIEW, 'the checks ran on the preview');
  assert.equal(mocks.seen.reports[0].sha, 'head-sha-1');
  assert.equal(mocks.seen.reports[0].results?.every((row) => row.pass), true);
});

test('auto_fix: the approved verdict starts the fix child with no fix signal, and the run waits on the PR', async () => {
  const mocks = lifecycle({
    autoFix: true,
    merge: { [PR_1]: { openPolls: 0, outcome: merged(PR_1, 'm1') } },
    deploys: [[{ id: 2, sha: 'm1', state: 'success' }]],
  });
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const work = mocks.findings.fixWork as unknown as (input: never) => Promise<unknown>;
  mocks.findings.fixWork = async (input: never) => {
    await held;
    return work(input);
  };
  const result = await withWorkers(mocks, async () => {
    const handle = await client.workflow.start(findingWorkflow, {
      workflowId: 'finding/mattpyle-com/lifecycle-auto-fix',
      taskQueue: FINDINGS,
      args: [input('auto-fix')],
    });
    await handle.signal(verdictSignal, APPROVE);
    const waiting = await untilState(handle, (s) => s.step === 'fixing' && Boolean(s.fixWorkflowId), 'fixing with a child');
    assert.match(waiting.fixWorkflowId ?? '', new RegExp(`^fix-attempt/mattpyle-com/${DEFECT_KEY}/`), 'the child is in the state while it runs');
    assert.equal(waiting.issueUrl ?? null, null, 'no issue');
    assert.equal(waiting.prUrl ?? null, null, 'no PR while Work runs');
    release();
    return skipResult(handle);
  });

  assert.equal(result.outcome, 'resolved');
  assert.equal(result.prUrl, PR_1);
  assert.equal(result.fixAttempts, 1);
  assert.deepEqual(mocks.calls.slice(0, 8), ['writeFindingVerdict', 'readFinding', 'readVerifyBlock', 'readSiteAutoFix', 'fixBaseCheck', 'fixWork', 'fixPublish', 'writeFindingFix']);
});

test('without auto_fix the approved run waits at waiting-fix and starts no fix', async () => {
  const mocks = lifecycle({ autoFix: false, merge: {} });
  await withWorkers(mocks, async () => {
    const handle = await client.workflow.start(findingWorkflow, {
      workflowId: 'finding/mattpyle-com/lifecycle-no-auto-fix',
      taskQueue: FINDINGS,
      args: [input('no-auto-fix')],
    });
    await handle.signal(verdictSignal, APPROVE);
    await untilState(handle, (s) => s.step === 'waiting-fix', 'waiting-fix');
    await env.sleep('10 minutes');
    assert.equal((await handle.query(findingStateQuery)).step, 'waiting-fix');
    assert.deepEqual(mocks.calls, ['writeFindingVerdict', 'readFinding', 'readVerifyBlock', 'readSiteAutoFix']);
    await handle.terminate('test over');
  });
});

const DIRECTION = { autoFix: true, kind: 'direction', refusal: 'its kind is direction, not defect or opportunity' };

test('auto_fix on, a finding the gate refuses: the approved run parks at waiting-fix with no attempt and no issue', async () => {
  const mocks = lifecycle({ settings: DIRECTION, merge: {} });
  await withWorkers(mocks, async () => {
    const handle = await client.workflow.start(findingWorkflow, {
      workflowId: 'finding/mattpyle-com/lifecycle-opportunity-parks',
      taskQueue: FINDINGS,
      args: [input('opportunity-parks')],
    });
    await handle.signal(verdictSignal, APPROVE);
    await untilState(handle, (s) => s.step === 'waiting-fix' && s.waitsForPerson === true, 'the decision at waiting-fix');
    await env.sleep('10 minutes');
    const state = await handle.query(findingStateQuery);
    assert.equal(state.step, 'waiting-fix');
    assert.equal(state.fixAttempts, 0);
    assert.equal(state.lastFixError, `${DEFECT_KEY} does not go to the fixer: its kind is direction, not defect or opportunity.`);
    assert.equal(state.waitsForPerson, true);
    assert.deepEqual(
      mocks.calls,
      ['writeFindingVerdict', 'readFindingSettings', 'readFinding', 'readVerifyBlock', 'readFindingSettings'],
      'no slot was asked for and no fix child was started',
    );
    await handle.terminate('test over');
  });
});

test('a fix signal on the parked finding runs the attempt, and the waiting reason clears', async () => {
  const mocks = lifecycle({ settings: DIRECTION, merge: {} });
  await withWorkers(mocks, async () => {
    const handle = await client.workflow.start(findingWorkflow, {
      workflowId: 'finding/mattpyle-com/lifecycle-opportunity-fix-signal',
      taskQueue: FINDINGS,
      args: [input('opportunity-fix-signal')],
    });
    await handle.signal(verdictSignal, APPROVE);
    await untilState(handle, (s) => s.step === 'waiting-fix' && s.waitsForPerson === true, 'parked');
    await handle.signal(fixSignal, FIX);
    const fixing = await untilState(handle, (s) => (s.fixAttempts ?? 0) === 1 && Boolean(s.fixWorkflowId), 'the attempt with its child');
    assert.equal(fixing.waitsForPerson, false);
    await untilRecorded(() => mocks.calls.includes('fixBaseCheck'), 'the base check');
    assert.deepEqual(mocks.calls.slice(0, 6), ['writeFindingVerdict', 'readFindingSettings', 'readFinding', 'readVerifyBlock', 'readFindingSettings', 'fixBaseCheck']);
    await handle.terminate('test over');
  });
});

test('a broken check parks the run, and a fix Update starts a second attempt in the same run that records the first', async () => {
  const script: Script = {
    merge: {
      [PR_1]: { openPolls: 0, outcome: merged(PR_1, 'm1') },
      [PR_2]: { openPolls: 0, outcome: merged(PR_2, 'm2') },
    },
    deploys: [[{ id: 2, sha: 'm1', state: 'success' }], [{ id: 3, sha: 'm2', state: 'success' }]],
  };
  const mocks = lifecycle(script);
  const checks = mocks.findings.runFindingChecks as unknown as (input: RunFindingChecksInput) => Promise<unknown>;
  let broken = true;
  mocks.findings.runFindingChecks = async (input: RunFindingChecksInput) => {
    if (!input.previewOrigin && broken) {
      throw ApplicationFailure.nonRetryable('check 1: the selector does not parse', 'VerifyCheckBroken');
    }
    return checks(input);
  };
  const result = await withWorkers(mocks, async (findings) => {
    assert.equal(findings.options.debugMode, false, 'this run keeps the workflow thread that production uses');
    const handle = await startApproved('broken');
    const parked = await untilState(handle, (s) => s.step === 'parked', 'parked');
    assert.equal(parked.parked?.kind, 'checks-broken');
    await untilRecorded(() => mocks.seen.comments.length > 0, 'the park comment');
    assert.match(mocks.seen.comments[0].body, /^Steward could not verify this fix: a check of the finding is broken or invalid\./);

    broken = false;
    const accepted = await handle.executeUpdate(requestFixUpdate, { args: [{ source: 'cli', at: '2026-10-14T09:00:00Z' }] });
    assert.equal(accepted.attempt, 2);
    assert.equal(accepted.priorPrUrl, PR_1);
    return (await handle.result()) as FindingWorkflowResult;
  }, undefined, { debugMode: false });

  assert.equal(result.outcome, 'resolved');
  assert.equal(result.fixAttempts, 2);
  assert.equal(result.prUrl, PR_2);
  assert.equal(mocks.calls.filter((c) => c === 'fixBaseCheck').length, 2);
  assert.equal(mocks.seen.children[1].afterPr, PR_1, 'the gate reads the earlier PR\'s file as approved');
  assert.equal(mocks.seen.fixes[1].earlier?.prUrl, PR_1);
  assert.match(mocks.seen.fixes[1].earlier?.note ?? '', /^https:\/\/github\.com\/.+\/pull\/401 merged at m1, and The verify verify\/.+ failed: check 1: the selector does not parse\. A new fix was asked for\.$/);
  const file = mocks.file();
  assert.match(file, new RegExp(`^  pr: ${PR_2}$`, 'm'));
  assert.match(file, /^## Fix attempts$/m);
  assert.match(file, new RegExp(`^- .+: ${PR_1} merged at m1, and The verify .+ A new fix was asked for\\.$`, 'm'));
});

test('a PR closed unmerged writes approved back, waits for a person, and the next fix starts a second child with no earlier PR', async () => {
  const mocks = lifecycle({
    merge: {
      [PR_1]: { openPolls: 0, outcome: { prUrl: PR_1, state: 'closed', mergeSha: null, at: '2026-10-13T19:00:00Z' } },
      [PR_2]: { openPolls: 0, outcome: merged(PR_2, 'm2') },
    },
    deploys: [[{ id: 3, sha: 'm2', state: 'success' }]],
  });
  const result = await withWorkers(mocks, async () => {
    const handle = await startApproved('closed');
    await untilState(
      handle,
      (state) => state.step === 'waiting-fix' && mocks.seen.returned.length === 1,
      'waiting-fix after one returned PR',
    );
    const waiting = await handle.query(findingStateQuery);
    assert.equal(waiting.prUrl, PR_1, 'the closed PR is still the last one');
    assert.equal(waiting.issueUrl ?? null, null);
    assert.equal(waiting.fixClosedUnmerged, true, 'a person closed it: the run waits for a person (STW-762)');
    await handle.signal(fixSignal, { ...FIX, at: '2026-10-13T19:30:00Z' });
    return handle.result();
  });

  assert.equal(result.outcome, 'resolved');
  assert.equal(result.prUrl, PR_2);
  assert.equal(result.fixAttempts, 2);
  assert.equal(mocks.seen.returned[0].prUrl, PR_1);
  assert.equal(mocks.seen.children[1].afterPr, undefined);
  assert.equal(mocks.seen.fixes[1].earlier, undefined);
  assert.deepEqual(
    mocks.calls.filter((c) => c.startsWith('await') || c.startsWith('write') || c.startsWith('fix')),
    [
      'writeFindingVerdict',
      'fixBaseCheck',
      'fixWork',
      'fixPublish',
      'writeFindingFix',
      'awaitPrPreview',
      'awaitFixPrMerge:closed',
      'writeFindingReturned',
      'fixBaseCheck',
      'fixWork',
      'fixPublish',
      'writeFindingFix',
      'awaitPrPreview',
      'awaitFixPrMerge:merged',
      'awaitProductionDeploy:m2',
      'writeFindingVerification:resolved',
    ],
  );
});

test('an attempt that parks at fix is retried by request-fix, then runs to resolved', async () => {
  const mocks = lifecycle({
    refuse: ['the fixer refused it'],
    merge: { [PR_2]: { openPolls: 0, outcome: merged(PR_2, 'm2') } },
    deploys: [[{ id: 3, sha: 'm2', state: 'success' }]],
  });
  const state = await withWorkers(mocks, async () => {
    const handle = await startApproved('pr-failed');
    const parked = await untilState(handle, (s) => s.step === 'parked' && s.parked?.stage === 'fix', 'the fix park');
    assert.equal(parked.parked?.kind, 'fix-refused');
    assert.match(parked.parked?.reason ?? '', /the fixer refused it/);
    await handle.executeUpdate(requestFixUpdate, { args: [{ source: 'cli', at: '2026-10-13T20:00:00Z' }] });
    const deadline = Date.now() + 30_000;
    for (;;) {
      const s = await handle.query(findingStateQuery);
      if (s.step === 'done') return s;
      if (Date.now() > deadline) assert.fail(`the retry never finished; the run is at ${s.step}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  });

  assert.equal(state.prUrl, PR_2);
  assert.equal(state.fixAttempts, 2);
  assert.equal(state.issueUrl ?? null, null);
  assert.equal(state.lastFixError, null);
  assert.equal(mocks.seen.notices.length, 1, 'one notice for the parked attempt');
  assert.equal(mocks.seen.notices[0].kind, 'fix-refused');
  assert.equal(mocks.calls.filter((c) => c === 'writeFindingFix').length, 1);
  assert.equal(mocks.calls.at(-1), 'writeFindingVerification:resolved');
});

function assertBoundedThenUnbounded(seen: boolean[], wait: string): void {
  const firstUnbounded = seen.indexOf(false);
  assert.ok(firstUnbounded > 0, `the ${wait} wait's attempts read ${JSON.stringify(seen)}: bounded first, then unbounded`);
  assert.ok(seen.slice(0, firstUnbounded).every(Boolean), `the bounded ${wait} wait read as bounded on every attempt`);
  assert.ok(seen.slice(firstUnbounded).every((b) => !b), `the ${wait} wait past its bound read as unbounded on every attempt`);
}

test('a deploy that never serves the merge commit: after 24 hours the run says so once and keeps waiting', async () => {
  const mocks = lifecycle({
    merge: { [PR_1]: { openPolls: 0, outcome: merged(PR_1, 'm1') } },
    deploys: [[{ id: 1, sha: 'old', state: 'success' }]],
  });
  await withWorkers(mocks, async () => {
    const handle = await startApproved('deploy-timeout');
    await untilState(handle, (s) => s.step === 'waiting-deploy', 'waiting-deploy');
    await env.sleep('36 hours');
    const state = await handle.query(findingStateQuery);
    assert.equal(state.step, 'waiting-deploy');
    assert.match(state.waitNote ?? '', /^Production did not serve m1 within 24 hours of the merge\. Waiting on since /);
    assert.equal((await handle.describe()).status.name, 'RUNNING');
    const memo = (await handle.describe()).memo as Record<string, unknown> | undefined;
    assert.match(String(memo?.waitsFor), /^waiting on the deploy past its first bound/);
    await handle.terminate('test over');
  });
  const polls = mocks.deployPolls();
  assert.ok(polls >= 740 && polls <= 775, `polled ${polls} times`);
  assert.equal(mocks.seen.comments.length, 1, 'said once on the PR');
  assert.match(mocks.seen.comments[0].body, /^Production did not serve m1 within 24 hours of the merge\.\n\nThe run keeps waiting, now every hour/);
  assertBoundedThenUnbounded(mocks.bounded.deploy, 'deploy');
  assert.ok(!mocks.calls.some((c) => c.startsWith('writeFindingVerification')), 'nothing was verified');
});

test('a PR nobody merges or closes: after 30 days the run says so once and keeps waiting on the merge', async () => {
  const mocks = lifecycle({
    merge: { [PR_1]: { openPolls: Number.POSITIVE_INFINITY, outcome: merged(PR_1, 'never') } },
    mergePollDelay: '1 day',
  });
  let waits: number[][] = [];
  await withWorkers(mocks, async () => {
    const handle = await startApproved('merge-timeout');
    await untilState(handle, (s) => s.step === 'waiting-merge', 'waiting-merge');
    await env.sleep('31 days');
    const state = await handle.query(findingStateQuery);
    assert.equal(state.step, 'waiting-merge');
    assert.match(state.waitNote ?? '', /pull\/401 was not merged or closed within 30 days\. Waiting on since /);
    assert.equal((await handle.describe()).status.name, 'RUNNING');
    const history = await handle.fetchHistory();
    waits = (history.events ?? [])
      .map((e) => e.activityTaskScheduledEventAttributes)
      .filter((a) => a?.activityType?.name === 'awaitFixPrMerge')
      .map((a) => [
        Number(a?.retryPolicy?.initialInterval?.seconds ?? 0),
        Number(a?.retryPolicy?.backoffCoefficient ?? 0),
        Number(a?.scheduleToCloseTimeout?.seconds ?? 0),
      ]);
    await handle.terminate('test over');
  });
  assert.deepEqual(waits.map(([interval, backoff]) => [interval, backoff]), [[300, 1], [300, 1]], 'every 5 minutes, both waits');
  assert.equal(waits[0][2], 30 * 86_400, 'the first wait is bounded at 30 days');
  assert.ok(waits[1][2] > 365 * 86_400, 'the second wait has no bound of its own');
  const polls = mocks.mergePolls()[PR_1];
  assert.ok(polls > 30, `polled ${polls} times`);
  assert.equal(mocks.seen.comments.length, 1);
  assert.match(mocks.seen.comments[0].body, /was not merged or closed within 30 days\.\n\nThe run keeps waiting: it goes on when this PR is merged or closed\./);
  assert.equal(mocks.deployPolls(), 0);
  assertBoundedThenUnbounded(mocks.bounded.merge, 'merge');
});

test('two merges close together: production skips the first one\'s deploy, and the later commit that contains it ends the wait', async () => {
  const mocks = lifecycle({
    merge: { [PR_1]: { openPolls: 0, outcome: merged(PR_1, 'm1') } },
    deploys: [
      [{ id: 1, sha: 'old', state: 'success' }],
      [{ id: 2, sha: 'm1', state: 'in_progress' }, { id: 1, sha: 'old', state: 'success' }],
      [{ id: 3, sha: 'm2', state: 'success' }, { id: 2, sha: 'm1', state: 'inactive' }, { id: 1, sha: 'old', state: 'inactive' }],
    ],
    contains: { 'm1...m2': true, 'm1...old': false },
  });
  const result = await withWorkers(mocks, async () => skipResult(await startApproved('two-merges')));

  assert.equal(result.outcome, 'resolved');
  assert.equal(result.mergeSha, 'm1');
  assert.equal(result.liveSha, 'm2');
  assert.equal(mocks.deployPolls(), 3);
});

test('a fix sent before the verdict is dropped', async () => {
  const mocks = lifecycle({ merge: {} });
  await withWorkers(mocks, async () => {
    const handle = await client.workflow.start(findingWorkflow, {
      workflowId: 'finding/mattpyle-com/lifecycle-early-fix',
      taskQueue: FINDINGS,
      args: [input('early-fix')],
    });
    await untilState(handle, (state) => state.step === 'waiting-verdict', 'waiting-verdict');
    await handle.signal(fixSignal, FIX);
    await handle.signal(verdictSignal, APPROVE);
    await untilState(handle, (state) => state.step === 'waiting-fix' && state.waitsForPerson === false, 'the decision at waiting-fix');
    assert.ok(!mocks.calls.includes('fixBaseCheck'), 'the early fix started nothing');
    await handle.terminate('test over');
  });
});

test('a rejected verdict ends a resolved run at the gate', async () => {
  const mocks = lifecycle({ merge: {} });
  const result = await withWorkers(mocks, async () => {
    const handle = await client.workflow.start(findingWorkflow, {
      workflowId: 'finding/mattpyle-com/lifecycle-rejected',
      taskQueue: FINDINGS,
      args: [input('rejected')],
    });
    await handle.signal(verdictSignal, { ...APPROVE, status: 'rejected', reason: 'By design.' });
    return skipResult(handle);
  });
  assert.equal(result.outcome, 'rejected');
  assert.deepEqual(mocks.calls, ['writeFindingVerdict']);
});
