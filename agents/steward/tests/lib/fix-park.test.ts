import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parkHoldLine } from '../../src/console/findings-model.js';
import { resumedLine } from '../../src/lib/finding-resume.js';
import {
  FIX_PARK_KINDS,
  FIX_PARK_RESUME_REFUSAL,
  fixParkResumeRefusal,
  isFixParkKind,
  parkComment,
  parkLine,
  parkMoves,
  parkTakesFix,
  rejectedAtParkLine,
  type FindingPark,
  type FindingParkKind,
  type FindingParkStage,
} from '../../src/lib/findings.js';

/**
 * The `fix` park's parts (STW-760, card STW-756 point 5.6 to 5.8): the stage,
 * the nine kinds and their texts, the refusal of `resume`, and the end text of
 * a rejection that names no pull request. No workflow parks with them yet.
 */

const KEY = 'a-key';
const SRC = path.join(fileURLToPath(new URL('../../src', import.meta.url)));

test('the nine kinds are the child\'s outcomes with a fix- prefix, and none reuses checks-failed', () => {
  assert.deepEqual([...FIX_PARK_KINDS], [
    'fix-checks-failed',
    'fix-refused',
    'fix-no-change',
    'fix-agent-failed',
    'fix-publish-refused',
    'fix-failed',
    'fix-cancelled',
    'fix-base-red',
    'fix-recut-cap',
  ]);
  for (const kind of FIX_PARK_KINDS) assert.ok(isFixParkKind(kind), kind);
  for (const kind of ['checks-failed', 'checks-broken', 'error', 'fix', '']) assert.ok(!isFixParkKind(kind), kind);
});

test('each kind has its own line in the memo, which steward finding list prints', () => {
  const lines = new Set<string>();
  for (const kind of FIX_PARK_KINDS) {
    const line = parkLine({ kind, stage: 'fix', reason: 'the reason' });
    assert.match(line, /^parked at fix \(.+\): the reason$/, kind);
    assert.doesNotMatch(line, /\(error\)/, `${kind} is not the generic error`);
    lines.add(line);
  }
  assert.equal(lines.size, FIX_PARK_KINDS.length);
  assert.equal(parkLine({ kind: 'checks-failed', stage: 'verify', reason: 'r' }), 'parked at verify (checks failed): r', 'the old kinds read as they did');
  assert.equal(parkLine({ kind: 'error', stage: 'merge', reason: 'r' }), 'parked at merge (error): r');
});

test('a fix park takes request-fix and a rejection, and resume has nothing to run again', () => {
  assert.equal(parkTakesFix('fix'), true);
  const moves = parkMoves(KEY, 'fix');
  assert.ok(moves.includes(`steward finding fix ${KEY}`));
  assert.ok(moves.includes(`steward finding reject ${KEY}`));
  assert.match(moves, /resume\` has no step to run again/);
  assert.match(moves, /closes by itself when the finding file is decided/);
  assert.doesNotMatch(moves, /clock/);
  assert.equal(fixParkResumeRefusal('fix'), FIX_PARK_RESUME_REFUSAL);
  assert.match(FIX_PARK_RESUME_REFUSAL, /parked at its fix/);
  assert.match(FIX_PARK_RESUME_REFUSAL, /request-fix/);
  for (const stage of ['merge', 'returned', 'deploy', 'verify', 'verdict', 'settings', 'record'] as FindingParkStage[]) {
    assert.equal(fixParkResumeRefusal(stage), null, `${stage} has a step to run again`);
  }
});

test('the park stage record refuses request-fix, and its moves say that resume writes the fix record again', () => {
  assert.equal(parkTakesFix('record'), false);
  const moves = parkMoves(KEY, 'record');
  assert.ok(moves.includes(`steward finding resume ${KEY}\` writes the fix record again`));
  assert.doesNotMatch(moves, /steward finding fix /, 'it offers no new attempt');
  assert.equal(parkTakesFix('fix'), true, 'the fix park still takes one');
});

test('no text of the fix stage says that nothing runs on a clock, and the comment says the run closes by itself', () => {
  for (const kind of FIX_PARK_KINDS) {
    const comment = parkComment({ kind, stage: 'fix', reason: 'because', moves: parkMoves(KEY, 'fix') }, 'w');
    assert.doesNotMatch(comment, /clock/, kind);
    assert.match(comment, /closes by itself when the finding file is decided/, kind);
  }
  const record = parkComment({ kind: 'error', stage: 'record', reason: 'r', moves: parkMoves(KEY, 'record') }, 'w');
  assert.match(record, /Nothing happens on a clock/, 'other stages keep their text');
});

test('a rejection at a fix park names no pull request; every other stage keeps its text', () => {
  const atFix = rejectedAtParkLine('fix', 'https://github.com/o/r/pull/1');
  assert.doesNotMatch(atFix, /pull\/1|PR/, 'the fix park holds no pull request, and an earlier one is not named');
  assert.match(atFix, /fix park/);
  for (const stage of ['merge', 'returned', 'deploy', 'verify', null] as Array<FindingParkStage | null>) {
    assert.equal(
      rejectedAtParkLine(stage, 'https://github.com/o/r/pull/1'),
      'Rejected after its fix PR https://github.com/o/r/pull/1, where it was parked.',
      `${stage}: the text rejectAtPark always wrote`,
    );
  }
  assert.equal(rejectedAtParkLine('verify', undefined), 'Rejected after its fix PR , where it was parked.');
});

test('the park comment of a fix kind does not say a check ran on production', () => {
  for (const kind of FIX_PARK_KINDS) {
    const park: Pick<FindingPark, 'kind' | 'stage' | 'reason' | 'moves'> = { kind, stage: 'fix', reason: 'because', moves: parkMoves(KEY, 'fix') };
    const comment = parkComment(park, 'finding/site/a-key');
    // A cap park did have a pull request, which Steward closed (STW-773): its text says so.
    assert.match(comment, kind === 'fix-recut-cap' ? /fix attempt ended with its pull request closed and no new one/ : /fix attempt ended with no pull request/, kind);
    assert.doesNotMatch(comment, /verified this fix on production/, kind);
  }
  const old = parkComment({ kind: 'checks-failed' as FindingParkKind, stage: 'verify', reason: 'r', moves: 'm' }, 'w');
  assert.match(old, /^Steward verified this fix on production, and a check failed\./);
});

test('the console says where a fix park is; the resumed line says there is nothing to run', () => {
  const park = (stage: FindingParkStage): FindingPark => ({
    kind: stage === 'fix' ? 'fix-no-change' : 'error',
    stage,
    reason: 'because.',
    since: '2026-12-05T00:00:00Z',
    moves: 'moves.',
    prUrl: null,
  });
  const hold = (stage: FindingParkStage) => parkHoldLine({ open: true, step: 'parked', parked: park(stage), waitNote: null });
  assert.equal(hold('fix'), 'Parked at its fix attempt, which ended with no pull request: because. moves.');
  assert.equal(hold('verify'), 'Parked at verify: because. moves.');
  const capped = parkHoldLine({ open: true, step: 'parked', parked: { ...park('fix'), kind: 'fix-recut-cap' }, waitNote: null });
  assert.equal(capped, 'Parked at its fix attempt, whose conflicting pull request was closed and not re-cut: because. moves.');
  assert.doesNotMatch(capped ?? '', /ended with no pull request/);
  assert.match(resumedLine(KEY, { stage: 'fix', attempt: 0 }), /nothing to run again at its fix park/);
  assert.match(resumedLine(KEY, { stage: 'returned', attempt: 0 }), /writes the closed PR back again/);
});

test('findingWorkflow reaches the fix park only through these pure helpers, and parks at fix with the child kinds (STW-762)', async () => {
  const source = await fs.readFile(path.join(SRC, 'workflows', 'finding.ts'), 'utf8');
  assert.match(source, /fixParkResumeRefusal\(state\.parked\.stage\)/, 'resumeRefusal asks the helper');
  assert.match(source, /rejectedAtParkLine\(parkedAt, state\.prUrl\)/, 'rejectAtPark asks the helper');
  assert.match(source, /stage: 'fix'/, 'the child path parks at the fix stage');
  assert.match(source, /executeChild\(fixAttemptWorkflow,/, 'the workflow starts the child');
});

test('only findingWorkflow schedules the notice and the issue close, through proxies typed from their own module (STW-762)', async () => {
  const files = await fs.readdir(path.join(SRC, 'workflows'));
  for (const file of files.filter((name) => name.endsWith('.ts') && name !== 'finding.ts')) {
    const text = await fs.readFile(path.join(SRC, 'workflows', file), 'utf8');
    assert.doesNotMatch(text, /openFixNotice|closeFixIssue/, file);
  }
  const finding = await fs.readFile(path.join(SRC, 'workflows', 'finding.ts'), 'utf8');
  assert.match(finding, /Pick<typeof findingsActivities, 'openFixNotice'>/);
  assert.match(finding, /Pick<typeof findingsActivities, 'closeFixIssue'>/);
  // The index does not export them; the proxies are typed from `activities/findings.ts` (record STW-766).
  const index = await fs.readFile(path.join(SRC, 'activities', 'index.ts'), 'utf8');
  assert.doesNotMatch(index, /openFixNotice|closeFixIssue/);
});
