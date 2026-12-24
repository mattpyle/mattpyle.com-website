import { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationFailure, CancelledFailure, Context } from '@temporalio/activity';
import { ApplicationFailureCategory } from '@temporalio/common';
import { Client, type WorkflowHandle } from '@temporalio/client';
import proto from '@temporalio/proto';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { QUEUE_FINDINGS, QUEUE_FINDINGS_CHECKS, QUEUE_FIX } from '../../src/config.js';
import { fixGateRefusal, type FixBaseCheckInput, type FixBaseCheckResult, type FixWorkInput, type FixWorkResult, type WorkOutcome } from '../../src/activities/fix-attempt.js';
import { runningWorkflowIds, sendSlotRequest, type AwaitFixPrMergeOptions, type CloseConflictingFixPrResult, type RedClose, type CloseFixIssueInput, type CloseFixNoticeInput, type FindingSettings, type OpenFixNoticeInput, type RequestFixSlotInput, type WriteFindingFixInput } from '../../src/activities/findings.js';
import { parseFindingBody } from '../../src/lib/findings.js';
import { causePaths } from '../../src/lib/fix-dispatch.js';
import { parseFrontmatter } from '../../src/lib/frontmatter.js';
import { findingStateQuery, findingWorkflow, verdictSignal, type FindingState, type FindingWorkflowInput } from '../../src/workflows/finding.js';
import { DEFECT_FINDING, DEFECT_KEY } from './finding-fixtures.js';
import { workResult } from './fix-child.js';
import { bounded, createTestEnv } from './test-env.js';
import type { Gate } from './until.js';
import { settings, skipVerdictMeasure } from './verdict-measure.js';
import { workflowBundle } from './workflow-bundle.js';

const SITE = 'mattpyle-com';
const SITE_REPO = 'mattpyle/mattpyle.com-website';
export const PR1 = `https://github.com/${SITE_REPO}/pull/601`;
export const PR2 = `https://github.com/${SITE_REPO}/pull/602`;
export const prOf = (n: number) => `https://github.com/${SITE_REPO}/pull/${600 + n}`;
export const NOTICE = `https://github.com/${SITE_REPO}/issues/701`;
const APPROVE = { status: 'approved' as const, reason: 'In the file.', source: 'file' as const, at: '2026-12-05T09:00:00.000Z' };
export const ASK = { source: 'cli' as const, at: '2026-12-05T10:00:00.000Z' };
export const RED_CHECK = 'axe-core Playwright audit and goldens';

export let env: TestWorkflowEnvironment;
let client: Client;

beforeEach(async () => {
  env = await createTestEnv();
  client = new Client({ connection: env.connection, namespace: env.namespace });
}, { timeout: 120_000 });

afterEach(async () => {
  await env?.teardown();
});

export type Handle = WorkflowHandle<typeof findingWorkflow>;

export const branchOutcome = (n: number): WorkOutcome => ({
  kind: 'branch',
  branch: `steward/fix-attempt/${SITE}/${DEFECT_KEY}/attempt-${n}`,
  commitSha: `c${n}`,
  files: ['src/pages/scorecard.astro'],
  reused: false,
  pr: { title: 't', body: 'b' },
});

export type Step = 'branch' | 'checks-failed' | 'refused' | 'no-change' | 'agent-failed' | 'publish-refused' | 'fault' | 'hang' | 'base-red';

export interface Scene {
  steps: Step[];
  now?: FindingSettings;
  merges?: ('open' | 'closed' | 'conflicting' | 'merged' | 'red')[];
  closes?: (CloseConflictingFixPrResult | 'throw')[];
  previewFails?: boolean;
  fixWriteFails?: { count: number; type: string };
  parkReadDown?: boolean;
  noticeFails?: string;
  noticeRetryIn?: string;
  holdNotice?: Gate;
  closeNotice?: () => Promise<void>;
  onFixWriteFail?: () => void;
  dispatch?: boolean;
  holdCleanup?: Gate;
}

export function fileData(text: string = DEFECT_FINDING): Record<string, unknown> {
  return { ...(parseFrontmatter(text).data as Record<string, unknown>) };
}

function mocks(scene: Scene) {
  const calls: string[] = [];
  const childInputs: FixBaseCheckInput[] = [];
  const fixWrites: WriteFindingFixInput[] = [];
  const notices: OpenFixNoticeInput[] = [];
  const closes: CloseFixIssueInput[] = [];
  const noticeCloses: CloseFixNoticeInput[] = [];
  const closeCalls: { prUrl: string; mode: string | undefined; red?: RedClose }[] = [];
  const mergeOptions: (AwaitFixPrMergeOptions | undefined)[] = [];
  const workInputs: FixWorkInput[] = [];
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
    requestFixSlot: async (input: RequestFixSlotInput) => {
      if (!scene.dispatch) return { paths: [], dispatched: false };
      const paths = causePaths(parseFindingBody(DEFECT_FINDING).cause);
      await sendSlotRequest(Context.current().client, input.site, {
        workflowId: input.workflowId,
        key: input.key,
        paths,
        ticket: input.ticket,
        at: input.at,
      });
      return { paths, dispatched: true };
    },
    runningWorkflowIds,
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
    closeConflictingFixPr: async (prUrl: string, mode?: string, red?: RedClose) => {
      calls.push('closeConflictingFixPr');
      closeCalls.push({ prUrl, mode, ...(red ? { red } : {}) });
      const scripted = scene.closes?.[closeCalls.length - 1];
      if (scripted === 'throw') throw ApplicationFailure.nonRetryable('GitHub refused the close', 'UnprocessableRequest');
      return scripted ?? { closed: true, siblings: [], files: [] };
    },
    awaitFixPrMerge: async (prUrl: string, options?: AwaitFixPrMergeOptions) => {
      if (Context.current().info.attempt === 1) mergeOptions.push(options);
      const script = scene.merges ?? ['open'];
      const state = script[Math.min(merges, script.length - 1)]!;
      merges++;
      calls.push(`awaitFixPrMerge:${state}`);
      if (state === 'open') {
        throw ApplicationFailure.create({ message: 'still open', type: 'FixPrOpen', nonRetryable: false, category: ApplicationFailureCategory.BENIGN });
      }
      if (state === 'red') return { prUrl, state, mergeSha: null, at: null, headSha: `h${merges}`, checks: [RED_CHECK] };
      return { prUrl, state, mergeSha: state === 'merged' ? 'm1' : null, at: null };
    },
    ...(scene.previewFails
      ? {
          readVerifyBlock: async () => ({ handoff: null, hasBlock: true, checks: [{ url: '/', kind: 'absent', text: 'old line' }], source: 'finding' as const }),
          awaitPrPreview: async () => ({ origin: 'https://preview.example', deploymentId: 7, sha: 'preview-sha' }),
          reportPreviewChecks: async () => ({ posted: true, failed: [1], draft: true }),
          runFindingChecks: async () => ({
            ranAt: '2026-12-20T09:00:00.000Z',
            passed: false,
            results: [{ n: 1, url: '/', kind: 'absent', pass: false, expected: '0 occurrences', measured: '1 occurrence' }],
          }),
        }
      : {}),
    openFixNotice: async (input: OpenFixNoticeInput) => {
      calls.push('openFixNotice');
      notices.push(input);
      await scene.holdNotice?.pass();
      if (scene.noticeRetryIn) {
        throw ApplicationFailure.create({ message: 'rate limited', type: 'RateLimited', nonRetryable: false, nextRetryDelay: scene.noticeRetryIn as '1 hour' });
      }
      if (scene.noticeFails) throw ApplicationFailure.nonRetryable('GitHub refused the issue', scene.noticeFails);
      return { repo: SITE_REPO, number: 701, url: NOTICE, reused: false };
    },
    closeFixNotice: async (input: CloseFixNoticeInput) => {
      if (Context.current().info.attempt === 1) {
        calls.push(`closeFixNotice:${input.cause}`);
        noticeCloses.push(input);
      }
      await scene.closeNotice?.();
      return { closed: [NOTICE] };
    },
    closeFixIssue: async (input: CloseFixIssueInput) => (calls.push('closeFixIssue'), closes.push(input), { closed: true, reason: null }),
    commentOnFixPr: async () => (calls.push('commentOnFixPr'), { posted: true }),
  });

  const fix = {
    fixWork: async (input: FixWorkInput): Promise<FixWorkResult> => {
      if (Context.current().info.attempt === 1) workInputs.push(input);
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
          const ctx = Context.current();
          const beating = setInterval(() => ctx.heartbeat({ part: 'agent' }), 100);
          try {
            await ctx.cancelled;
            throw new Error('unreachable');
          } catch (err) {
            await scene.holdCleanup?.pass();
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
  return { findings, fix, calls, childInputs, fixWrites, notices, closes, noticeCloses, closeCalls, mergeOptions, workInputs, order, count, file };
}

function input(): FindingWorkflowInput {
  return {
    site: SITE,
    key: DEFECT_KEY,
    repo: 'mattpyle/argus',
    findingPath: `sites/${SITE}/findings/${DEFECT_KEY}.md`,
    indexPath: `sites/${SITE}/findings/INDEX.md`,
  };
}

export async function run<T>(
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
  const checks = await Worker.create({
    connection: server.nativeConnection,
    taskQueue: QUEUE_FINDINGS_CHECKS,
    activities: m.findings,
    shutdownGraceTime: '2s',
  });
  const out = await checks.runUntil(
    fix.runUntil(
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
    ),
  );
  return { m, out };
}

export async function until(handle: Pick<Handle, 'query'>, ready: (s: FindingState) => boolean, what: string): Promise<FindingState> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const s = await handle.query(findingStateQuery);
    if (ready(s)) return s;
    if (Date.now() > deadline) assert.fail(`the run never reached ${what}; it is at ${s.step} (${JSON.stringify(s.parked ?? null)})`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

export const E = proto.temporal.api.enums.v1.EventType;

export async function childStarts(handle: Handle): Promise<number> {
  const history = await handle.fetchHistory();
  return (history.events ?? []).filter(
    (e) => e.eventType === E.EVENT_TYPE_START_CHILD_WORKFLOW_EXECUTION_INITIATED &&
      e.startChildWorkflowExecutionInitiatedEventAttributes?.workflowType?.name === 'fixAttemptWorkflow',
  ).length;
}

export const parkedAtFix = (s: FindingState) => s.step === 'parked' && s.parked?.stage === 'fix';
export const noticed = (s: FindingState) => parkedAtFix(s) && Boolean(s.parked?.noticeUrl || s.parked?.noticeError);

export async function untilDailyTimers(handle: Handle, count = 1): Promise<void> {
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
