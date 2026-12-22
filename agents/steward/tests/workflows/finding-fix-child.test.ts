import { test } from 'node:test';
import assert from 'node:assert/strict';
import proto from '@temporalio/proto';
import { QUEUE_FINDINGS } from '../../src/config.js';
import { fixGateRefusal } from '../../src/activities/fix-attempt.js';
import { FIX_CHILD_PATCH, findingStateQuery, findingWorkflow, fixChildEnding, requestFixUpdate, resumeUpdate, type FindingWorkflowResult } from '../../src/workflows/finding.js';
import type { FixAttemptResult } from '../../src/workflows/fix-attempt.js';
import { ASK, branchOutcome, childStarts, E, env, fileData, noticed, PR1, PR2, prOf, RED_CHECK, run, until, untilDailyTimers, type Scene } from '../helpers/finding-fix-child.js';
import { DEFECT_FINDING, DEFECT_KEY } from '../helpers/finding-fixtures.js';
import { workResult } from '../helpers/fix-child.js';
import { settings } from '../helpers/verdict-measure.js';

test('the run keeps five fields of the child result, never work, and every outcome has an ending', () => {
  const secret = 'the agent said something private';
  const base = { prUrl: null, branch: null, reason: 'npm test exited 1', base: { sha: 'abcdef1234', red: null, known: true } };
  const work = workResult({ kind: 'checks-failed', check: 'npm test', exitCode: 1, timedOut: false, tail: secret });
  const ending = fixChildEnding({ ...base, outcome: 'checks-failed', work });
  assert.deepEqual(ending, {
    kind: 'park',
    parkKind: 'fix-checks-failed',
    reason: 'The fix ended checks-failed on abcdef1: npm test exited 1.',
    summary: 'checks-failed on abcdef1: npm test exited 1',
  });
  assert.ok(!JSON.stringify(ending).includes(secret));
  const kinds: Record<string, string> = {
    'checks-failed': 'fix-checks-failed',
    refused: 'fix-refused',
    'no-change': 'fix-no-change',
    'agent-failed': 'fix-agent-failed',
    'publish-refused': 'fix-publish-refused',
  };
  for (const [outcome, kind] of Object.entries(kinds)) {
    const e = fixChildEnding({ ...base, outcome, work } as FixAttemptResult);
    assert.equal(e.kind === 'park' && e.parkKind, kind, outcome);
  }
  const red = fixChildEnding({ ...base, outcome: 'base-red', work: null });
  assert.equal(red.kind === 'park' && red.parkKind, 'fix-base-red');
  const pr = fixChildEnding({ ...base, outcome: 'pull-request', prUrl: PR1, branch: 'b', reason: null, work: workResult(branchOutcome(1)) });
  assert.deepEqual(pr, { kind: 'pull-request', prUrl: PR1, branch: 'b', files: ['src/pages/scorecard.astro'], summary: `pull-request on abcdef1: ${PR1}` });
});

test('a child that returns a pull request records the marker, writes fixing with the PR, and takes the preview test to the merge wait', async () => {
  const { m, out } = await run({ steps: ['branch'] }, async (_m, handle) => {
    const s = await until(handle, (x) => x.step === 'waiting-merge', 'the merge wait');
    const history = await handle.fetchHistory();
    await handle.terminate('test over');
    return { s, history };
  });
  assert.equal(out.s.prUrl, PR1);
  assert.equal(out.s.issueUrl, null);
  assert.match(out.s.fixWorkflowId ?? '', /^fix-attempt\/mattpyle-com\/content-perfect-score-labelled-fail--scorecard\/\d{4}-\d{2}-\d{2}T\d{6}Z-1$/);
  assert.equal(out.s.fixResult, `pull-request on greensh: ${PR1}`);
  assert.ok(out.s.previewResult, 'the preview test ran');
  assert.equal(m.fixWrites.length, 1);
  assert.equal(m.fixWrites[0]!.prUrl, PR1);
  assert.ok(!m.calls.includes('openFixIssue') && !m.calls.includes('awaitFixPr'), 'no issue, no PR poll');
  const events = out.history.events ?? [];
  const markers = events
    .map((e) => e.upsertWorkflowSearchAttributesEventAttributes?.searchAttributes?.indexedFields?.TemporalChangeVersion?.data)
    .filter(Boolean)
    .map((d) => Buffer.from(d as Uint8Array).toString('utf8'));
  assert.ok(markers.some((d) => d.includes(FIX_CHILD_PATCH)), `the fix-child marker is recorded: ${markers.join(', ')}`);
  const child = events.find((e) => e.eventType === E.EVENT_TYPE_START_CHILD_WORKFLOW_EXECUTION_INITIATED)?.startChildWorkflowExecutionInitiatedEventAttributes;
  assert.equal(child?.taskQueue?.name, QUEUE_FINDINGS);
  assert.equal(child?.parentClosePolicy, proto.temporal.api.enums.v1.ParentClosePolicy.PARENT_CLOSE_POLICY_REQUEST_CANCEL);
  assert.equal(child?.workflowId, out.s.fixWorkflowId);
  assert.ok(!JSON.stringify(out.s).includes('claude-test'));
});

test('a conflict re-cut passes the closed pull request as afterPr and earlier, and the real gate accepts it', async () => {
  const { m, out } = await run({ steps: ['branch'], merges: ['conflicting', 'open'] }, async (_m, handle) => {
    const s = await until(handle, (x) => x.step === 'waiting-merge' && x.prUrl === PR2, 'the second merge wait');
    await handle.terminate('test over');
    return s;
  });
  assert.equal(out.fixAttempts, 2, 'the re-cut started with no person');
  assert.equal(m.childInputs.length, 2);
  assert.equal(m.childInputs[0]!.afterPr, undefined);
  assert.equal(m.childInputs[1]!.afterPr, PR1, 'the child is given the closed conflicting PR');
  assert.equal(m.fixWrites.length, 2);
  assert.equal(m.fixWrites[1]!.earlier?.prUrl, PR1, 'the record names the closed PR as earlier');
  assert.match(m.fixWrites[1]!.earlier?.note ?? '', /conflicted with master and was closed/);
  const fixing = { ...fileData(), status: 'fixing', links: { pr: PR1 } };
  assert.match(fixGateRefusal({ key: DEFECT_KEY, loop: true }, { data: fixing, text: DEFECT_FINDING }) ?? '', /does not go to the fixer/);
  assert.equal(fixGateRefusal({ key: DEFECT_KEY, loop: true, afterPr: PR1 }, { data: fixing, text: DEFECT_FINDING }), null);
});

test('the third conflict for one word closes the PR with the cap, writes the finding back and parks; request-fix passes the real gate and counts again (STW-773)', async () => {
  const { m, out } = await run({ steps: ['branch'], merges: ['conflicting', 'conflicting', 'conflicting', 'conflicting', 'open'], dispatch: true }, async (_m, handle) => {
    const parked = await until(handle, noticed, 'the cap park and its notice');
    const starts = await childStarts(handle);
    const answer = await handle.executeUpdate(requestFixUpdate, { args: [ASK] });
    const s = await until(handle, (x) => x.step === 'waiting-merge' && x.prUrl === prOf(5), 'the merge wait of the fifth attempt');
    await handle.terminate('test over');
    return { parked, starts, answer, s };
  });
  assert.equal(out.starts, 3);
  assert.deepEqual(m.closeCalls.slice(0, 3), [
    { prUrl: prOf(1), mode: 'recut' },
    { prUrl: prOf(2), mode: 'recut' },
    { prUrl: prOf(3), mode: 'cap' },
  ]);
  assert.equal(out.parked.parked?.kind, 'fix-recut-cap');
  assert.equal(out.parked.parked?.stage, 'fix');
  assert.equal(out.parked.parked?.prUrl, null);
  assert.equal(out.parked.fixAttempts, 3);
  for (const n of [1, 2, 3]) assert.ok(out.parked.parked?.reason.includes(prOf(n)), `the reason names ${prOf(n)}`);
  assert.equal(m.notices[0]!.kind, 'fix-recut-cap');
  assert.equal(m.notices.length, 1, 'one notice');
  assert.match(m.fixWrites[1]!.earlier?.note ?? '', /re-cut 1 of 2\.$/);
  assert.match(m.fixWrites[2]!.earlier?.note ?? '', /re-cut 2 of 2\.$/);
  assert.equal(m.fixWrites[2]!.earlier?.prUrl, prOf(2));
  assert.equal(m.count('writeFindingReturned'), 1);
  const closeAt = m.calls.flatMap((c, i) => (c === 'closeConflictingFixPr' ? [i] : []));
  assert.ok(m.calls.indexOf('writeFindingReturned') > closeAt[2]!, 'the third close came first');
  assert.ok(m.calls.indexOf('writeFindingReturned') < closeAt[3]!, 'and the write-back before the next attempt');
  assert.ok(m.calls.indexOf('writeFindingReturned') < m.calls.indexOf('openFixNotice'), 'the write-back before the notice');
  assert.equal(out.answer.attempt, 4);
  assert.equal(m.childInputs[3]!.afterPr, undefined, 'a request-fix after the cap names no closed PR');
  assert.equal(m.fixWrites[3]!.prUrl, prOf(4));
  assert.equal(m.fixWrites[3]!.earlier, undefined, 'a person\'s word is not a re-cut');
  assert.deepEqual(m.closeCalls[3], { prUrl: prOf(4), mode: 'recut' });
  assert.equal(m.childInputs[4]!.afterPr, prOf(4));
  assert.match(m.fixWrites[4]!.earlier?.note ?? '', /re-cut 1 of 2\.$/, 'the count restarted at the person\'s word');
  assert.equal(out.s.fixAttempts, 5);
});

test('a red result closes the PR in red mode, re-cuts, and gives the next Work the failed checks at that sha', async () => {
  const { m, out } = await run({ steps: ['branch'], merges: ['red', 'open'] }, async (_m, handle) => {
    const s = await until(handle, (x) => x.step === 'waiting-merge' && x.prUrl === PR2, 'the second merge wait');
    await handle.terminate('test over');
    return s;
  });
  assert.equal(out.fixAttempts, 2, 'the re-cut started with no person');
  assert.deepEqual(m.closeCalls, [{ prUrl: PR1, mode: 'recut', red: { sha: 'h1', checks: [RED_CHECK] } }]);
  assert.equal(m.childInputs[1]!.afterPr, PR1, 'the child is given the closed red PR');
  assert.equal(m.workInputs[0]!.recutCause, undefined, 'the first attempt has no cause');
  assert.deepEqual(m.workInputs[1]!.recutCause, { kind: 'red', sha: 'h1', checks: [RED_CHECK] });
  const note = m.fixWrites[1]!.earlier?.note ?? '';
  assert.ok(note.includes(PR1) && note.includes(RED_CHECK), note);
});

test('one conflict and two reds reach the cap, and the park and the notice name each cause', async () => {
  const { m, out } = await run({ steps: ['branch'], merges: ['conflicting', 'red', 'red', 'open'], dispatch: true }, async (_m, handle) => {
    const parked = await until(handle, noticed, 'the cap park and its notice');
    await handle.terminate('test over');
    return parked;
  });
  assert.deepEqual(
    m.closeCalls.map((c) => [c.mode, c.red?.sha ?? null]),
    [
      ['recut', null],
      ['recut', 'h2'],
      ['cap', 'h3'],
    ],
  );
  assert.equal(out.parked?.kind, 'fix-recut-cap');
  const reason = out.parked?.reason ?? '';
  for (const part of [prOf(1), prOf(2), prOf(3), RED_CHECK]) assert.ok(reason.includes(part), part);
  assert.ok(m.fixWrites[1]!.earlier?.note?.includes(prOf(1)), 'the conflict note names its PR');
  assert.ok(m.fixWrites[2]!.earlier?.note?.includes(prOf(2)) && m.fixWrites[2]!.earlier.note.includes(RED_CHECK), 'the red note names its PR and check');
  assert.equal(m.count('writeFindingReturned'), 1);
});

test('a red close that fails is not tried again in a loop: the next wait skips red on that sha', async () => {
  const { m, out } = await run({ steps: ['branch'], merges: ['red', 'open'], closes: ['throw'] }, async (live, handle) => {
    await until(handle, (x) => x.step === 'waiting-merge' && live.count('awaitFixPrMerge') >= 2, 'the wait after the failed close');
    await env.sleep('1 hour');
    const s = await handle.query(findingStateQuery);
    await handle.terminate('test over');
    return s;
  });
  assert.equal(m.closeCalls.length, 1, 'one close');
  assert.equal(m.mergeOptions[0]?.skipRed, undefined, 'the first wait skips nothing');
  assert.equal(m.mergeOptions[1]?.skipRed, 'h1', 'the wait after the failed close skips the red sha');
  assert.equal(out.prUrl, PR1);
  assert.equal(out.fixAttempts, 1);
  assert.ok((out.lastFixError ?? '').includes(RED_CHECK), 'the error names the check');
});

test('a red PR that moved before the close is waited on again, not re-cut', async () => {
  const { m, out } = await run({ steps: ['branch'], merges: ['red', 'open'], closes: [{ closed: false, siblings: [], files: [], reason: 'moved' }] }, async (live, handle) => {
    await until(handle, (x) => x.step === 'waiting-merge' && live.count('awaitFixPrMerge') >= 2, 'the wait after the moved close');
    const s = await handle.query(findingStateQuery);
    await handle.terminate('test over');
    return s;
  });
  assert.equal(m.closeCalls.length, 1);
  assert.equal(m.mergeOptions[1]?.skipRed, undefined, 'after a moved answer nothing is skipped');
  assert.equal(out.prUrl, PR1);
  assert.equal(out.fixAttempts, 1);
});

test('red wins over a failed preview test: the PR is closed and re-cut', async () => {
  const { m, out } = await run({ steps: ['branch'], merges: ['red', 'open'], previewFails: true }, async (_m, handle) => {
    const s = await until(handle, (x) => x.step === 'waiting-merge' && x.prUrl === PR2, 'the second merge wait');
    await handle.terminate('test over');
    return s;
  });
  assert.ok(out.previewResult, 'the preview test ran');
  assert.equal(m.closeCalls[0]!.red?.sha, 'h1');
  assert.equal(out.fixAttempts, 2);
});

test('closed unmerged: no second child starts by itself in two days', async () => {
  const { m, out } = await run({ steps: ['branch'], merges: ['closed'] }, async (_m, handle) => {
    const s = await until(handle, (x) => x.step === 'waiting-fix' && x.fixClosedUnmerged === true, 'the wait after the close');
    await env.sleep('2 days');
    await untilDailyTimers(handle, 3);
    const after = await handle.query(findingStateQuery);
    const starts = await childStarts(handle);
    await handle.terminate('test over');
    return { s, after, starts };
  });
  assert.equal(out.starts, 1);
  assert.equal(out.after.step, 'waiting-fix');
  assert.equal(out.after.fixAttempts, 1);
  assert.ok(m.count('readFindingSettings') >= 3, 'the wait reads the settings once a day');
});

test('a failed writeFindingFix parks at record, refuses request-fix, and resume writes again and goes on to the preview test', async () => {
  const { m, out } = await run({ steps: ['branch'], fixWriteFails: { count: 1, type: 'FindingMalformed' } }, async (_m, handle) => {
    const parked = await until(handle, (x) => x.step === 'parked' && x.parked?.stage === 'record', 'the record park');
    const refused = await handle.executeUpdate(requestFixUpdate, { args: [ASK] }).then(
      () => null,
      (err: Error) => String(err.cause ?? err),
    );
    await handle.executeUpdate(resumeUpdate, { args: [ASK] });
    const s = await until(handle, (x) => x.step === 'waiting-merge', 'the merge wait');
    const starts = await childStarts(handle);
    await handle.terminate('test over');
    return { parked, refused, s, starts };
  });
  assert.equal(out.parked.parked?.prUrl, PR1, 'the record park names the open pull request');
  assert.match(out.parked.parked?.reason ?? '', /fix record was not written/);
  assert.ok(out.refused, 'request-fix is refused at record');
  assert.equal(m.count('writeFindingFix'), 2);
  assert.equal(out.starts, 1, 'resume wrote again; no new child');
  assert.ok(out.s.previewResult, 'then the preview test');
});

test('a writeFindingFix that meets FindingMoved on a decided file ends closed, and the note names the open pull request', async () => {
  const scene: Scene = { steps: ['branch'], fixWriteFails: { count: 1, type: 'FindingMoved' } };
  scene.onFixWriteFail = () => (scene.now = settings({ autoFix: true, status: 'resolved' }));
  const { out } = await run(scene, async (_m, handle) => {
    return await env.client.workflow.getHandle<typeof findingWorkflow>(handle.workflowId).result();
  });
  const result = out as FindingWorkflowResult;
  assert.equal(result.outcome, 'closed');
  assert.ok((result.note ?? '').includes(PR1), `the note names the open pull request: ${result.note}`);
});
