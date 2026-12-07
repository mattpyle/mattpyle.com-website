import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationFailure, CancelledFailure, Context } from '@temporalio/activity';
import { ApplicationFailureCategory } from '@temporalio/common';
import { Client, WorkflowFailedError, type WorkflowHandle } from '@temporalio/client';
import proto from '@temporalio/proto';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { QUEUE_FINDINGS, QUEUE_FIX } from '../../src/config.js';
import { fixGateRefusal, type FixBaseCheckInput, type FixBaseCheckResult, type FixWorkInput, type FixWorkResult, type WorkOutcome } from '../../src/activities/fix-attempt.js';
import type { CloseFixIssueInput, FindingSettings, OpenFixNoticeInput, WriteFindingFixInput } from '../../src/activities/findings.js';
import { parseFrontmatter } from '../../src/lib/frontmatter.js';
import {
  FIX_CHILD_PATCH,
  findingStateQuery,
  findingWorkflow,
  fixChildEnding,
  requestFixUpdate,
  resumeUpdate,
  verdictSignal,
  verdictUpdate,
  type FindingState,
  type FindingWorkflowInput,
  type FindingWorkflowResult,
} from '../../src/workflows/finding.js';
import type { FixAttemptResult } from '../../src/workflows/fix-attempt.js';
import { bounded, createLocalEnv, createTestEnv } from '../helpers/test-env.js';
import { workflowBundle } from '../helpers/workflow-bundle.js';
import { settings, skipVerdictMeasure } from '../helpers/verdict-measure.js';
import { DEFECT_FINDING, DEFECT_KEY } from '../helpers/finding-fixtures.js';

/**
 * `findingWorkflow` starts the fix child (STW-762, card STW-756 point 5). The
 * real `findingWorkflow` and the real `fixAttemptWorkflow` run on one server,
 * with mocked activities on both queues: `steward-findings` for the run, the
 * child, the base check and Publish, and `steward-fix` for Work.
 *
 * Each test has its own server and awaits at most one thing through the
 * time-skipping client (an `env.sleep`), for the reason
 * `finding-lifecycle.test.ts` gives; everything else goes through a plain
 * client in real time. The two cancel tests run on a real dev server, as the
 * cancel in `fix-attempt.test.ts` does: a cancel reaches Work on a heartbeat's
 * reply, which needs wall time, and the worker's heartbeat throttle is cut to
 * 100 ms from the 48 s that Work's 60-second timeout gives.
 */

const SITE = 'mattpyle-com';
const SITE_REPO = 'mattpyle/mattpyle.com-website';
const PR1 = `https://github.com/${SITE_REPO}/pull/601`;
const PR2 = `https://github.com/${SITE_REPO}/pull/602`;
/** The pull request Publish opens for each attempt: 601, 602, 603 and on. */
const prOf = (n: number) => `https://github.com/${SITE_REPO}/pull/${600 + n}`;
const NOTICE = `https://github.com/${SITE_REPO}/issues/701`;
const APPROVE = { status: 'approved' as const, reason: 'In the file.', source: 'file' as const, at: '2026-12-05T09:00:00.000Z' };
const ASK = { source: 'cli' as const, at: '2026-12-05T10:00:00.000Z' };

let env: TestWorkflowEnvironment;
let client: Client;

beforeEach(async () => {
  env = await createTestEnv();
  client = new Client({ connection: env.connection, namespace: env.namespace });
}, { timeout: 120_000 });

afterEach(async () => {
  await env?.teardown();
});

type Handle = WorkflowHandle<typeof findingWorkflow>;

function workResult(outcome: WorkOutcome): FixWorkResult {
  return { outcome, model: 'claude-test', claude: null, looks: [], checks: [], parts: [], memoryBefore: null, memoryAfter: null, isolation: null, agentEnvNames: [], totalMs: 0 };
}

const branchOutcome = (n: number): WorkOutcome => ({
  kind: 'branch',
  branch: `steward/fix-attempt/${SITE}/${DEFECT_KEY}/attempt-${n}`,
  commitSha: `c${n}`,
  files: ['src/pages/scorecard.astro'],
  reused: false,
  pr: { title: 't', body: 'b' },
});

/** What Work does on each attempt of the run. The last entry repeats. */
type Step = 'branch' | 'checks-failed' | 'refused' | 'no-change' | 'agent-failed' | 'publish-refused' | 'fault' | 'hang' | 'base-red';

interface Scene {
  steps: Step[];
  /** What the settings read answers. */
  now?: FindingSettings;
  /** The merge wait's answers in order; the last repeats. Absent: the PR stays open. */
  merges?: ('open' | 'closed' | 'conflicting' | 'merged')[];
  /** How many `writeFindingFix` calls fail first, and with what type. */
  fixWriteFails?: { count: number; type: string };
  /** The daily read at the fix park fails retryably while this is true. */
  parkReadDown?: boolean;
  /** `openFixNotice` fails with this type. */
  noticeFails?: string;
  /** Called when a `writeFindingFix` fails, before it throws: a person decides the file meanwhile. */
  onFixWriteFail?: () => void;
}

/** The finding file as the mocks hold it: the gate in the base check reads it. */
function fileData(text: string = DEFECT_FINDING): Record<string, unknown> {
  return { ...(parseFrontmatter(text).data as Record<string, unknown>) };
}

function mocks(scene: Scene) {
  const calls: string[] = [];
  const childInputs: FixBaseCheckInput[] = [];
  const fixWrites: WriteFindingFixInput[] = [];
  const notices: OpenFixNoticeInput[] = [];
  const closes: CloseFixIssueInput[] = [];
  const closeCalls: { prUrl: string; mode: string | undefined }[] = [];
  const order: string[] = [];
  let attempt = 0;
  let merges = 0;
  let fixWriteFails = scene.fixWriteFails?.count ?? 0;
  const file = fileData();
  const step = () => scene.steps[Math.min(attempt - 1, scene.steps.length - 1)]!;

  const findings = skipVerdictMeasure({
    writeFindingVerdict: async () => ({ findingCommitSha: null, indexCommitSha: null, commitSha: 'c1' }),
    readFindingSettings: async () => {
      calls.push('readFindingSettings');
      if (scene.parkReadDown) {
        throw ApplicationFailure.create({ message: 'GitHub is down', type: 'Unavailable', nonRetryable: false });
      }
      return scene.now ?? settings({ autoFix: true });
    },
    readFinding: async () => ({ text: DEFECT_FINDING, sha: 'f1' }),
    readVerifyBlock: async () => ({ handoff: null, hasBlock: false, checks: [], source: 'finding' as const }),
    requestFixSlot: async () => ({ paths: [], dispatched: false }),
    // The base check: the real gate on the file as it now stands, then a green or red master.
    fixBaseCheck: async (input: FixBaseCheckInput): Promise<FixBaseCheckResult> => {
      if (Context.current().info.attempt === 1) {
        attempt++;
        childInputs.push(input);
        calls.push(`fixBaseCheck:${attempt}`);
      }
      const refusal = fixGateRefusal(input, { data: file, text: DEFECT_FINDING });
      if (refusal) return { kind: 'refused', reason: refusal };
      if (step() === 'base-red') {
        throw ApplicationFailure.create({
          message: 'master is red',
          type: 'BaseRed',
          nonRetryable: false,
          details: [{ check: 'Site tests & astro check', sha: 'redsha0', conclusion: 'failure', url: null }],
        });
      }
      return { kind: 'green', sha: 'greensha' };
    },
    fixPublish: async () => {
      if (step() === 'publish-refused') throw ApplicationFailure.nonRetryable('Validation Failed', 'UnprocessableRequest');
      return { prUrl: prOf(attempt) };
    },
    writeFindingFix: async (input: WriteFindingFixInput) => {
      calls.push('writeFindingFix');
      if (fixWriteFails > 0) {
        fixWriteFails--;
        scene.onFixWriteFail?.();
        throw ApplicationFailure.nonRetryable('the write was refused', scene.fixWriteFails!.type);
      }
      fixWrites.push(input);
      file.status = 'fixing';
      file.links = { pr: input.prUrl };
      return { findingCommitSha: null, indexCommitSha: null, commitSha: null };
    },
    writeFindingReturned: async () => {
      calls.push('writeFindingReturned');
      file.status = 'approved';
      return { findingCommitSha: null, indexCommitSha: null, commitSha: null };
    },
    closeConflictingFixPr: async (prUrl: string, mode?: string) => (
      calls.push('closeConflictingFixPr'), closeCalls.push({ prUrl, mode }), { closed: true, siblings: [] }
    ),
    awaitFixPrMerge: async (prUrl: string) => {
      const script = scene.merges ?? ['open'];
      const state = script[Math.min(merges, script.length - 1)]!;
      merges++;
      calls.push(`awaitFixPrMerge:${state}`);
      if (state === 'open') {
        throw ApplicationFailure.create({ message: 'still open', type: 'FixPrOpen', nonRetryable: false, category: ApplicationFailureCategory.BENIGN });
      }
      return { prUrl, state, mergeSha: state === 'merged' ? 'm1' : null, at: null };
    },
    openFixNotice: async (input: OpenFixNoticeInput) => {
      calls.push('openFixNotice');
      notices.push(input);
      if (scene.noticeFails) throw ApplicationFailure.nonRetryable('GitHub refused the issue', scene.noticeFails);
      return { repo: SITE_REPO, number: 701, url: NOTICE, reused: false };
    },
    closeFixIssue: async (input: CloseFixIssueInput) => (calls.push('closeFixIssue'), closes.push(input), { closed: true, reason: null }),
    commentOnFixPr: async () => (calls.push('commentOnFixPr'), { posted: true }),
  });

  const fix = {
    fixWork: async (input: FixWorkInput): Promise<FixWorkResult> => {
      const now = step();
      calls.push(`fixWork:${now}`);
      switch (now) {
        case 'branch':
        case 'publish-refused':
          return workResult(branchOutcome(attempt));
        case 'checks-failed':
          return workResult({ kind: 'checks-failed', check: 'npm test', exitCode: 1, timedOut: false, tail: 'not ok 1' });
        case 'refused':
          return workResult({ kind: 'refused', reason: 'the change touches .github/' });
        case 'no-change':
          return workResult({ kind: 'no-change', finalMessage: null });
        case 'agent-failed':
          return workResult({ kind: 'agent-failed', reason: 'the agent ran out of turns', finalMessage: null });
        case 'fault':
          throw ApplicationFailure.nonRetryable('no model key', 'KeyMissing');
        case 'hang': {
          // The agent's turn: it ends only when a cancel arrives, then Work cleans up.
          const ctx = Context.current();
          const beating = setInterval(() => ctx.heartbeat({ part: 'agent' }), 100);
          try {
            await ctx.cancelled;
            throw new Error('unreachable');
          } catch (err) {
            await new Promise((r) => setTimeout(r, 300));
            order.push('cleaned up');
            throw err instanceof CancelledFailure ? err : new CancelledFailure('cancelled');
          } finally {
            clearInterval(beating);
          }
        }
        default:
          throw new Error(`no Work for ${now} (${input.workflowId})`);
      }
    },
  };

  const count = (name: string) => calls.filter((c) => c === name || c.startsWith(`${name}:`)).length;
  return { findings, fix, calls, childInputs, fixWrites, notices, closes, closeCalls, order, count, file };
}

/** An input that holds identity only, as a start sends now: the run reads its settings at the verdict. */
function input(): FindingWorkflowInput {
  return {
    site: SITE,
    key: DEFECT_KEY,
    repo: 'mattpyle/argus',
    findingPath: `sites/${SITE}/findings/${DEFECT_KEY}.md`,
    indexPath: `sites/${SITE}/findings/INDEX.md`,
  };
}

async function run<T>(
  scene: Scene,
  body: (m: ReturnType<typeof mocks>, handle: Handle) => Promise<T>,
  opts: { local?: TestWorkflowEnvironment; id?: string } = {},
): Promise<{ m: ReturnType<typeof mocks>; out: T }> {
  const server = opts.local ?? env;
  const c = opts.local ? new Client({ connection: server.connection, namespace: server.namespace }) : client;
  const m = mocks(scene);
  const bundle = await workflowBundle();
  const findings = await Worker.create({
    connection: server.nativeConnection,
    taskQueue: QUEUE_FINDINGS,
    workflowBundle: bundle,
    activities: m.findings,
    maxHeartbeatThrottleInterval: '100 milliseconds',
    shutdownGraceTime: '2s',
  });
  const fix = await Worker.create({
    connection: server.nativeConnection,
    taskQueue: QUEUE_FIX,
    activities: m.fix,
    maxHeartbeatThrottleInterval: '100 milliseconds',
    shutdownGraceTime: '2s',
  });
  const out = await fix.runUntil(
    findings.runUntil(
      bounded(
        (async () => {
          const handle = await c.workflow.start(findingWorkflow, {
            workflowId: `finding/${SITE}/${opts.id ?? 'child'}`,
            taskQueue: QUEUE_FINDINGS,
            args: [input()],
          });
          await handle.signal(verdictSignal, APPROVE);
          return await body(m, handle);
        })(),
        110_000,
      ),
    ),
  );
  return { m, out };
}

async function until(handle: Pick<Handle, 'query'>, ready: (s: FindingState) => boolean, what: string): Promise<FindingState> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const s = await handle.query(findingStateQuery);
    if (ready(s)) return s;
    if (Date.now() > deadline) assert.fail(`the run never reached ${what}; it is at ${s.step} (${JSON.stringify(s.parked ?? null)})`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const E = proto.temporal.api.enums.v1.EventType;

async function childStarts(handle: Handle): Promise<number> {
  const history = await handle.fetchHistory();
  return (history.events ?? []).filter(
    (e) => e.eventType === E.EVENT_TYPE_START_CHILD_WORKFLOW_EXECUTION_INITIATED &&
      e.startChildWorkflowExecutionInitiatedEventAttributes?.workflowType?.name === 'fixAttemptWorkflow',
  ).length;
}

const parkedAtFix = (s: FindingState) => s.step === 'parked' && s.parked?.stage === 'fix';
/** Parked at `fix` with the notice's outcome known: the park sets its step before the notice call returns. */
const noticed = (s: FindingState) => parkedAtFix(s) && Boolean(s.parked?.noticeUrl || s.parked?.noticeError);

/**
 * Until the run's history holds `count` one-day timers started after its last
 * child closed: the fix park's daily read, or the wait's, has begun. The park
 * opens its notice, if any, before it starts that timer, so every call the park
 * makes before it waits is on the stubs' records by then.
 */
async function untilDailyTimers(handle: Handle, count = 1): Promise<void> {
  const deadline = Date.now() + 60_000;
  const closed = new Set([
    E.EVENT_TYPE_CHILD_WORKFLOW_EXECUTION_COMPLETED,
    E.EVENT_TYPE_CHILD_WORKFLOW_EXECUTION_FAILED,
    E.EVENT_TYPE_CHILD_WORKFLOW_EXECUTION_CANCELED,
    E.EVENT_TYPE_CHILD_WORKFLOW_EXECUTION_TERMINATED,
  ]);
  for (;;) {
    const events = (await handle.fetchHistory()).events ?? [];
    let from = -1;
    events.forEach((e, i) => {
      if (closed.has(e.eventType as number)) from = i;
    });
    const timers = events
      .slice(from + 1)
      .filter((e) => e.eventType === E.EVENT_TYPE_TIMER_STARTED && Number(e.timerStartedEventAttributes?.startToFireTimeout?.seconds ?? 0) === 86_400).length;
    if (from >= 0 && timers >= count) return;
    if (Date.now() > deadline) assert.fail(`the run never started ${count} daily timer(s) after its child; it has ${timers}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Until Work has started: the run names its child just before the start. */
async function untilWorking(m: { calls: string[] }, handle: Handle): Promise<FindingState> {
  const deadline = Date.now() + 60_000;
  while (!m.calls.includes('fixWork:hang')) {
    if (Date.now() > deadline) assert.fail('Work never started');
    await new Promise((r) => setTimeout(r, 50));
  }
  return await handle.query(findingStateQuery);
}

// ---------------------------------------------------------------------------
// The child's result: five fields, never `work` (point 5.4)
// ---------------------------------------------------------------------------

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
  assert.deepEqual(pr, { kind: 'pull-request', prUrl: PR1, branch: 'b', summary: `pull-request on abcdef1: ${PR1}` });
});

// ---------------------------------------------------------------------------
// A pull request: every step an Action pull request takes (point 5.4)
// ---------------------------------------------------------------------------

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
  // The preview test ran: this finding has no checks, so it was skipped with its line.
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
  // The state holds the one-line summary, never Work's record.
  assert.ok(!JSON.stringify(out.s).includes('claude-test'));
});

// ---------------------------------------------------------------------------
// A pull request closed unmerged waits for a person; a conflict re-cuts (point 5.5)
// ---------------------------------------------------------------------------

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
  // Without `afterPr` the same gate refuses the re-cut: the file says fixing with PR1.
  const fixing = { ...fileData(), status: 'fixing', links: { pr: PR1 } };
  assert.match(fixGateRefusal({ key: DEFECT_KEY, loop: true }, { data: fixing, text: DEFECT_FINDING }) ?? '', /does not go to the fixer/);
  assert.equal(fixGateRefusal({ key: DEFECT_KEY, loop: true, afterPr: PR1 }, { data: fixing, text: DEFECT_FINDING }), null);
});

test('the third conflict for one word closes the PR with the cap, writes the finding back and parks; request-fix passes the real gate and counts again (STW-773)', async () => {
  // Conflicts on attempts 1, 2 and 3 (two re-cuts, then the cap); the person's attempt 4 conflicts once and re-cuts.
  const { m, out } = await run({ steps: ['branch'], merges: ['conflicting', 'conflicting', 'conflicting', 'conflicting', 'open'] }, async (_m, handle) => {
    const parked = await until(handle, noticed, 'the cap park and its notice');
    const starts = await childStarts(handle);
    const answer = await handle.executeUpdate(requestFixUpdate, { args: [ASK] });
    const s = await until(handle, (x) => x.step === 'waiting-merge' && x.prUrl === prOf(5), 'the merge wait of the fifth attempt');
    await handle.terminate('test over');
    return { parked, starts, answer, s };
  });
  // Two re-cuts, then the cap: three paid children, never a fourth by itself.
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
  // The re-cuts are numbered at the conflict.
  assert.match(m.fixWrites[1]!.earlier?.note ?? '', /re-cut 1 of 2\.$/);
  assert.match(m.fixWrites[2]!.earlier?.note ?? '', /re-cut 2 of 2\.$/);
  assert.equal(m.fixWrites[2]!.earlier?.prUrl, prOf(2));
  // The write-back ran once for the cap; the real gate then accepts the person's attempt with no afterPr.
  assert.equal(m.count('writeFindingReturned'), 1);
  const closeAt = m.calls.flatMap((c, i) => (c === 'closeConflictingFixPr' ? [i] : []));
  assert.ok(m.calls.indexOf('writeFindingReturned') > closeAt[2]!, 'the third close came first');
  assert.ok(m.calls.indexOf('writeFindingReturned') < closeAt[3]!, 'and the write-back before the next attempt');
  assert.ok(m.calls.indexOf('writeFindingReturned') < m.calls.indexOf('openFixNotice'), 'the write-back before the notice');
  assert.equal(out.answer.attempt, 4);
  assert.equal(m.childInputs[3]!.afterPr, undefined, 'a request-fix after the cap names no closed PR');
  assert.equal(m.fixWrites[3]!.prUrl, prOf(4));
  assert.equal(m.fixWrites[3]!.earlier, undefined, 'a person\'s word is not a re-cut');
  // A person's word starts the count again: attempt 4 conflicts and is re-cut, not capped.
  assert.deepEqual(m.closeCalls[3], { prUrl: prOf(4), mode: 'recut' });
  assert.equal(m.childInputs[4]!.afterPr, prOf(4));
  assert.match(m.fixWrites[4]!.earlier?.note ?? '', /re-cut 1 of 2\.$/, 'the count restarted at the person\'s word');
  assert.equal(out.s.fixAttempts, 5);
});

test('closed unmerged: no second child starts by itself in two days', async () => {
  const { m, out } = await run({ steps: ['branch'], merges: ['closed'] }, async (_m, handle) => {
    const s = await until(handle, (x) => x.step === 'waiting-fix' && x.fixClosedUnmerged === true, 'the wait after the close');
    await env.sleep('2 days');
    // Two days hold two daily reads; each starts the next day's timer once it has answered.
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

// ---------------------------------------------------------------------------
// The record park (point 5.2)
// ---------------------------------------------------------------------------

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
  // The decided-elsewhere read answers resolved.
  scene.onFixWriteFail = () => (scene.now = settings({ autoFix: true, status: 'resolved' }));
  const { out } = await run(scene, async (_m, handle) => {
    return await env.client.workflow.getHandle<typeof findingWorkflow>(handle.workflowId).result();
  });
  const result = out as FindingWorkflowResult;
  assert.equal(result.outcome, 'closed');
  assert.ok((result.note ?? '').includes(PR1), `the note names the open pull request: ${result.note}`);
});

// ---------------------------------------------------------------------------
// Every ending without a pull request parks at `fix` (points 5.2, 5.6 to 5.8)
// ---------------------------------------------------------------------------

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
      // The second daily read can land a moment after the skip: wait for it, then count.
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
  // On a real dev server, as the cancels below: a termination of a running child needs wall time.
  // The two days are held by the endings above, which share this park.
  const local = await createLocalEnv();
  try {
    const plain = new Client({ connection: local.connection, namespace: local.namespace });
    const { m, out } = await run(
      { steps: ['hang'] },
      async (mm, handle) => {
        const running = await untilWorking(mm, handle);
        await plain.workflow.getHandle(running.fixWorkflowId!).terminate('a person ended it');
        const s = await until(handle, noticed, 'the fix park and its notice');
        // The park has begun to wait: any start it would make by itself would come before this timer.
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
  assert.match(result.note ?? '', /Closed at its fix park: the finding file says resolved\. Its notice .*issues\/701/);
});

// R4: a fix park holds no PR, though an earlier attempt's PR is still in `state.prUrl`.
// Attempt 1's PR closes unmerged; attempt 2 parks at fix; each ending names no PR.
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

// ---------------------------------------------------------------------------
// Cancel (point 5.9), on a real dev server
// ---------------------------------------------------------------------------

test('a cancel of the child alone parks the run with fix-cancelled and no notice', { timeout: 120_000 }, async () => {
  const local = await createLocalEnv();
  try {
    const plain = new Client({ connection: local.connection, namespace: local.namespace });
    const { m, out } = await run(
      { steps: ['hang'] },
      async (mm, handle) => {
        const running = await untilWorking(mm, handle);
        await plain.workflow.getHandle(running.fixWorkflowId!).cancel();
        const s = await until(handle, parkedAtFix, 'the fix park');
        // The park has decided on its notice (none) and begun to wait, so `notices` is final.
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
  try {
    const plain = new Client({ connection: local.connection, namespace: local.namespace });
    const { m, out } = await run(
      { steps: ['hang'] },
      async (mm, handle) => {
        const running = await untilWorking(mm, handle);
        await handle.cancel();
        const error = await handle.result().then(
          () => undefined,
          (err: unknown) => err,
        );
        mm.order.push('run closed');
        const child = await plain.workflow.getHandle(running.fixWorkflowId!).describe();
        return { error, childStatus: child.status.name, history: await handle.fetchHistory() };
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
