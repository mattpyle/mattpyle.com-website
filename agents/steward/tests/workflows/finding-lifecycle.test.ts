import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { Client, type WorkflowHandle } from '@temporalio/client';
import type { Worker, WorkerOptions } from '@temporalio/worker';
import { ApplicationFailure, Context } from '@temporalio/activity';
import { waitIsBounded } from '../../src/lib/wait-delay.js';
import { ApplicationFailureCategory, type Duration } from '@temporalio/common';
import proto from '@temporalio/proto';
import { bounded, createTestEnv } from '../helpers/test-env.js';
import { createFindingsWorkers } from '../helpers/findings-workers.js';
import { workflowBundle } from '../helpers/workflow-bundle.js';
import { settings, skipVerdictMeasure } from '../helpers/verdict-measure.js';
import {
  findingStateQuery,
  findingWorkflow,
  fixSignal,
  OPEN_UNTIL_VERIFIED_PATCH,
  requestFixUpdate,
  resumeUpdate,
  verdictSignal,
  verdictUpdate,
  type FindingState,
  type FindingWorkflowInput,
  type FindingWorkflowResult,
} from '../../src/workflows/finding.js';
import type {
  AwaitPrPreviewInput,
  AwaitProductionDeployInput,
  CloseFixIssueInput,
  FindingSettings,
  FixPrOutcome,
  OpenFixIssueInput,
  OpenFixNoticeInput,
  RequestFixSlotInput,
  PrPreview,
  ProductionDeploy,
  ProductionRead,
  ReadProductionDeployInput,
  ReportPreviewChecksInput,
  ReportPreviewChecksResult,
  CommentOnFixPrInput,
  WriteFindingFixInput,
  WriteFindingReturnedInput,
  WriteFindingVerificationInput,
} from '../../src/activities/findings.js';
import { runningWorkflowIds, sendSlotRequest } from '../../src/activities/findings.js';
import type { RunFindingChecksInput } from '../../src/activities/verify-finding.js';
import type { FixBaseCheckInput } from '../../src/activities/fix-attempt.js';
import { fixChildActivities } from '../helpers/fix-child.js';
import {
  compareContains,
  failedChecks,
  liveDeployment,
  setFindingFixAttempt,
  setFrontmatterFix,
  type DeploymentRecord,
  type FindingVerdict,
} from '../../src/lib/findings.js';
import { parseFrontmatter } from '../../src/lib/frontmatter.js';
import type { VerifyCheck } from '../../src/lib/verify-checks.js';
import { DEFECT_FINDING, DEFECT_KEY, FIXING_FINDING, FIX_PR, ORIGIN } from '../helpers/finding-fixtures.js';
import { ResumeRefused, parkedRun, requestResume } from '../../src/lib/finding-resume.js';

const FINDINGS = 'steward-findings';
const SITE_REPO = 'mattpyle/mattpyle.com-website';
const PR_1 = `https://github.com/${SITE_REPO}/pull/401`;
const PR_2 = `https://github.com/${SITE_REPO}/pull/402`;
const PREVIEW = 'https://mattpyle-com-website-abc123-mattpyles-projects.vercel.app';
const CHECK: VerifyCheck = { url: `${ORIGIN}/scorecard/`, kind: 'text', expect: { contains: '1 axe violation (Fail)' } };

let env: TestWorkflowEnvironment;
let client: Client;

beforeEach(async () => {
  env = await createTestEnv();
  client = new Client({ connection: env.connection, namespace: env.namespace });
}, { timeout: 120_000 });

afterEach(async () => {
  await env?.teardown();
});

function skipResult(handle: { workflowId: string }) {
  return env.client.workflow.getHandle<typeof findingWorkflow>(handle.workflowId).result();
}

function notYet(message: string, type: string, nextRetryDelay?: Duration): ApplicationFailure {
  return ApplicationFailure.create({ message, type, nonRetryable: false, category: ApplicationFailureCategory.BENIGN, nextRetryDelay });
}

interface Script {
  autoFix?: boolean;
  settings?: Partial<FindingSettings>;
  refuse?: (string | null)[];
  prPolls?: number[];
  look?: boolean[];
  slotPaths?: string[];
  merge: Record<string, { openPolls: number; outcome: FixPrOutcome }>;
  mergePollDelay?: Duration;
  deploys?: DeploymentRecord[][];
  contains?: Record<string, boolean>;
  passes?: boolean;
  previewPasses?: boolean;
  previewPolls?: number;
  previewNever?: boolean;
  previewFail?: string;
  noBypass?: boolean;
  noBlock?: boolean;
  liveContains?: boolean;
  liveFromRead?: number;
}

function lifecycle(script: Script) {
  const calls: string[] = [];
  let finding = DEFECT_FINDING;
  const mergePolls: Record<string, number> = {};
  let deployPolls = 0;
  let liveReads = 0;
  const bounded: { merge: boolean[]; deploy: boolean[] } = { merge: [], deploy: [] };
  const seen: {
    children: FixBaseCheckInput[];
    notices: OpenFixNoticeInput[];
    closes: CloseFixIssueInput[];
    issues: OpenFixIssueInput[];
    returned: WriteFindingReturnedInput[];
    deploy: AwaitProductionDeployInput[];
    previews: AwaitPrPreviewInput[];
    previewRuns: RunFindingChecksInput[];
    reports: ReportPreviewChecksInput[];
    verification?: WriteFindingVerificationInput;
    comments: CommentOnFixPrInput[];
    fixes: WriteFindingFixInput[];
    slots: number[];
  } = {
    children: [],
    notices: [],
    closes: [],
    issues: [],
    returned: [],
    deploy: [],
    previews: [],
    previewRuns: [],
    reports: [],
    comments: [],
    fixes: [],
    slots: [],
  };
  const previewPolls: Record<string, number> = {};

  const findings = {
    writeFindingVerdict: async () => {
      calls.push('writeFindingVerdict');
      return { findingCommitSha: 'c-v1', indexCommitSha: 'c-v2', commitSha: 'c-v2' };
    },
    requestFixSlot: async (input: RequestFixSlotInput) => {
      seen.slots.push(input.ticket);
      const paths = script.slotPaths ?? [];
      if (paths.length === 0) return { paths, dispatched: false };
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
    readSiteAutoFix: async () => {
      calls.push('readSiteAutoFix');
      return script.autoFix ?? false;
    },
    ...(script.settings
      ? {
          readFindingSettings: async () => {
            calls.push('readFindingSettings');
            return settings(script.settings);
          },
        }
      : {}),
    ...fixChildActivities({
      prFor: (attempt) => (attempt === 1 ? PR_1 : PR_2),
      calls,
      refuse: (attempt) => script.refuse?.[attempt - 1] ?? null,
      inputs: seen.children,
    }),
    openFixNotice: async (input: OpenFixNoticeInput) => {
      calls.push('openFixNotice');
      seen.notices.push(input);
      return { repo: SITE_REPO, number: 701, url: `https://github.com/${SITE_REPO}/issues/701`, reused: false };
    },
    closeFixIssue: async (input: CloseFixIssueInput) => {
      calls.push('closeFixIssue');
      seen.closes.push(input);
      return { closed: true, reason: null };
    },
    writeFindingFix: async (input: WriteFindingFixInput) => {
      calls.push('writeFindingFix');
      seen.fixes.push(input);
      finding = input.earlier
        ? setFindingFixAttempt(setFrontmatterFix(finding, input.prUrl), input.earlier.at, input.earlier.note)
        : FIXING_FINDING;
      return { findingCommitSha: 'c-f1', indexCommitSha: 'c-f2', commitSha: 'c-f2' };
    },
    commentOnFixPr: async (input: CommentOnFixPrInput) => {
      calls.push('commentOnFixPr');
      seen.comments.push(input);
      return { posted: true };
    },
    awaitPrPreview: async (input: AwaitPrPreviewInput): Promise<PrPreview> => {
      seen.previews.push(input);
      const n = (previewPolls[input.prUrl] = (previewPolls[input.prUrl] ?? 0) + 1);
      if (script.previewFail) throw ApplicationFailure.nonRetryable('The Preview deployment ended failure.', script.previewFail);
      if (script.previewNever || n <= (script.previewPolls ?? 0)) {
        throw notYet('No Preview deployment of the head yet.', 'PreviewNotReady');
      }
      calls.push('awaitPrPreview');
      return { origin: PREVIEW, deploymentId: 7, sha: 'head-sha-1' };
    },
    reportPreviewChecks: async (input: ReportPreviewChecksInput): Promise<ReportPreviewChecksResult> => {
      calls.push('reportPreviewChecks');
      seen.reports.push(input);
      const failed = failedChecks(input.results);
      return { posted: true, failed, draft: failed.length > 0 };
    },
    awaitFixPrMerge: async (prUrl: string): Promise<FixPrOutcome> => {
      bounded.merge.push(waitIsBounded(Context.current().info));
      const n = (mergePolls[prUrl] = (mergePolls[prUrl] ?? 0) + 1);
      const plan = script.merge[prUrl];
      if (n <= plan.openPolls) throw notYet(`${prUrl} is still open.`, 'PrStillOpen', script.mergePollDelay);
      calls.push(`awaitFixPrMerge:${plan.outcome.state}`);
      return plan.outcome;
    },
    awaitProductionDeploy: async (input: AwaitProductionDeployInput): Promise<ProductionDeploy> => {
      bounded.deploy.push(waitIsBounded(Context.current().info));
      seen.deploy.push(input);
      const timeline = script.deploys ?? [];
      const list = timeline[Math.min(deployPolls, timeline.length - 1)] ?? [];
      deployPolls++;
      const live = liveDeployment(list);
      if (!live) throw notYet('No production deployment yet.', 'DeployNotLive');
      const compare = script.contains?.[`${input.mergeSha}...${live.sha}`] ? 'ahead' : 'behind';
      if (live.sha !== input.mergeSha && !compareContains(compare)) {
        throw notYet(`${live.sha} does not contain ${input.mergeSha}.`, 'DeployNotLive');
      }
      calls.push(`awaitProductionDeploy:${live.sha}`);
      return { liveSha: live.sha, deploymentId: live.id };
    },
    writeFindingReturned: async (input: WriteFindingReturnedInput) => {
      calls.push('writeFindingReturned');
      seen.returned.push(input);
      finding = DEFECT_FINDING;
      return { findingCommitSha: 'c-r1', indexCommitSha: 'c-r2', commitSha: 'c-r2' };
    },
  };

  const verify = {
    readFinding: async (_repo: string, path: string) => {
      calls.push('readFinding');
      return { path, text: finding, sha: 'sha-1', data: parseFrontmatter(finding).data };
    },
    readFixPr: async (prUrl: string) => {
      calls.push('readFixPr');
      return { prUrl, merged: true, mergedAt: '2026-10-13T20:00:00Z' };
    },
    readProductionDeploy: async (input: ReadProductionDeployInput): Promise<ProductionRead> => {
      calls.push('readProductionDeploy');
      liveReads++;
      const contains = script.liveFromRead !== undefined ? liveReads >= script.liveFromRead : (script.liveContains ?? true);
      if (!contains && input.requireLive) throw notYet('Production serves old, which does not contain m1 (behind).', 'FixNotLive');
      return {
        prUrl: input.prUrl,
        mergeSha: 'm1',
        liveSha: contains ? 'm1' : 'old',
        deploymentId: 2,
        contains,
        why: contains ? '' : 'Production serves old, which does not contain m1 (behind).',
        readAt: '2026-10-13T21:00:00.000Z',
      };
    },
    readVerifyBlock: async () => {
      calls.push('readVerifyBlock');
      if (script.noBlock) return { handoff: null, hasBlock: false, checks: [], source: 'finding' as const };
      return { handoff: null, hasBlock: true, checks: [CHECK], source: 'finding' as const };
    },
    runFindingChecks: async (input: RunFindingChecksInput) => {
      calls.push('runFindingChecks');
      if (input.previewOrigin) {
        seen.previewRuns.push(input);
        if (script.noBypass) {
          throw ApplicationFailure.nonRetryable('VERCEL_AUTOMATION_BYPASS_SECRET is not set on the worker.', 'PreviewBypassMissing');
        }
      }
      const pass = input.previewOrigin ? (script.previewPasses ?? true) : (script.passes ?? true);
      return {
        ranAt: '2026-10-13T21:00:00.000Z',
        passed: pass,
        results: input.checks.map((c, i) => ({
          n: i + 1,
          url: c.url,
          kind: c.kind,
          pass,
          expected: 'contains "1 axe violation (Fail)"',
          measured: pass ? '1 occurrence' : '0 occurrences',
        })),
      };
    },
    writeFindingVerification: async (input: WriteFindingVerificationInput) => {
      calls.push(`writeFindingVerification:${input.verification.status}`);
      seen.verification = input;
      return { findingCommitSha: 'c-w1', indexCommitSha: 'c-w2', commitSha: 'c-w2' };
    },
  };

  return {
    findings: { ...findings, ...verify } as Record<string, (...args: never[]) => Promise<unknown>>,
    calls,
    seen,
    file: () => finding,
    mergePolls: () => mergePolls,
    deployPolls: () => deployPolls,
    liveReads: () => liveReads,
    bounded,
  };
}

async function withWorkers<T>(
  mocks: ReturnType<typeof lifecycle>,
  fn: (findings: Worker) => Promise<T>,
  boundMs?: number,
  options: Pick<WorkerOptions, 'debugMode'> = {},
): Promise<T> {
  const findingsWorker = await createFindingsWorkers({
    ...options,
    connection: env.nativeConnection,
    workflowBundle: await workflowBundle(),
    activities: skipVerdictMeasure(mocks.findings),
    taskQueue: FINDINGS,
  });
  return await findingsWorker.runUntil(bounded(fn(findingsWorker.findings), boundMs));
}

function input(id: string): FindingWorkflowInput {
  return {
    site: 'mattpyle-com',
    key: DEFECT_KEY,
    repo: 'mattpyle/argus',
    findingPath: `sites/mattpyle-com/findings/${DEFECT_KEY}.md`,
    indexPath: 'sites/mattpyle-com/findings/INDEX.md',
    stopAfter: 'resolved',
    handoffPath: `sites/mattpyle-com/handoffs/${DEFECT_KEY}.md`,
    branch: `fix/finding-${DEFECT_KEY}-${id}`,
    origin: ORIGIN,
  };
}

const APPROVE: FindingVerdict = { status: 'approved', reason: 'Real.', source: 'cli', at: '2026-10-13T18:00:00Z' };
const FIX = { source: 'cli' as const, at: '2026-10-13T18:05:00Z' };

async function startApproved(id: string) {
  const handle = await client.workflow.start(findingWorkflow, {
    workflowId: `finding/mattpyle-com/lifecycle-${id}`,
    taskQueue: FINDINGS,
    args: [input(id)],
  });
  await handle.signal(verdictSignal, APPROVE);
  await handle.signal(fixSignal, FIX);
  return handle;
}

const merged = (prUrl: string, mergeSha: string): FixPrOutcome => ({ prUrl, state: 'merged', mergeSha, at: '2026-10-13T20:00:00Z' });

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

test('a check fails on production: the run parks at verify, says so once on the PR, and a resume that passes ends it resolved', async () => {
  const script: Script = {
    merge: { [PR_1]: { openPolls: 0, outcome: merged(PR_1, 'm1') } },
    deploys: [[{ id: 2, sha: 'm1', state: 'success' }]],
    passes: false,
  };
  const mocks = lifecycle(script);
  const result = await withWorkers(mocks, async () => {
    const handle = await startApproved('reopened');
    const parked = await untilState(handle, (s) => s.step === 'parked', 'parked');
    assert.equal(parked.parked?.kind, 'checks-failed');
    assert.equal(parked.parked?.stage, 'verify');
    assert.match(parked.parked?.reason ?? '', /^Production at m1 failed check 1 \(text on https:\/\/www\.mattpyle\.com\/scorecard\/\) expected contains "1 axe violation \(Fail\)" and measured 0 occurrences\. The finding is reopened\.$/);
    assert.match(parked.parked?.moves ?? '', /steward finding resume .+ verifies again; `steward finding fix .+` starts a new fix attempt\.$/);
    assert.equal(mocks.seen.verification?.verification.status, 'reopened', 'the child wrote the file reopened');
    const memo = (await handle.describe()).memo as Record<string, unknown> | undefined;
    assert.match(String(memo?.waitsFor), /^parked at verify \(checks failed\): Production at m1 failed/);
    await untilRecorded(() => mocks.seen.comments.length > 0, 'the park comment');
    assert.equal(mocks.seen.comments.length, 1, 'one comment on the PR');
    assert.equal(mocks.seen.comments[0].prUrl, PR_1);
    assert.match(mocks.seen.comments[0].body, /^Steward verified this fix on production, and a check failed\./);
    assert.match(mocks.seen.comments[0].marker, /^<!-- steward-finding-park mattpyle-com\/.+ attempt-1 park-checks-failed-verify -->$/);

    const again = await handle.executeUpdate(resumeUpdate, { args: [{ source: 'cli', at: '2026-10-14T09:00:00Z' }] });
    assert.deepEqual(again, { stage: 'verify', attempt: 1 });
    await untilState(handle, (s) => s.step === 'parked' && mocks.calls.filter((c) => c === 'writeFindingVerification:reopened').length === 2, 'parked a second time');
    assert.equal(mocks.seen.comments.length, 1, 'a repeat adds no comment');

    script.passes = true;
    const key = handle.workflowId.split('/')[2];
    assert.equal((await parkedRun(client, 'mattpyle-com', key))?.parked?.stage, 'verify');
    const resumed = await requestResume(client, 'mattpyle-com', key, '2026-10-15T09:00:00Z');
    assert.equal(resumed.workflowId, handle.workflowId);
    return (await handle.result()) as FindingWorkflowResult;
  });

  assert.equal(result.outcome, 'resolved');
  assert.equal(mocks.seen.comments.length, 1, 'neither resume added a comment');
  assert.equal(mocks.calls.at(-1), 'writeFindingVerification:resolved');
  assert.equal(mocks.calls.filter((c) => c === 'fixBaseCheck').length, 1, 'no second fix was started by the run');
});

test('merged and deployed, and the finding has no verify block: confirmed by the deploy, written resolved', async () => {
  const mocks = lifecycle({
    merge: { [PR_1]: { openPolls: 0, outcome: merged(PR_1, 'm1') } },
    deploys: [[{ id: 2, sha: 'm1', state: 'success' }]],
    noBlock: true,
  });
  const result = await withWorkers(mocks, async () => skipResult(await startApproved('confirmed')));

  assert.equal(result.outcome, 'confirmed');
  assert.match(result.note ?? '', /^Confirmed by its deploy: production serves m1, which contains m1\. No check could measure the fix\.$/);
  assert.equal(result.liveSha, 'm1');
  assert.ok(!mocks.calls.includes('runFindingChecks'));
  assert.deepEqual(mocks.calls.slice(-5), [
    'readFinding',
    'readFixPr',
    'readVerifyBlock',
    'readProductionDeploy',
    'writeFindingVerification:resolved',
  ]);
  assert.equal(mocks.seen.verification?.verification.deploy?.prUrl, FIX_PR, 'the PR the finding names');
  assert.deepEqual(mocks.seen.verification?.verification.rows, []);
});

test('no verify block, and production does not yet contain the fix: the verify retries in its slow phase until it does, then confirms', async () => {
  const mocks = lifecycle({
    merge: { [PR_1]: { openPolls: 0, outcome: merged(PR_1, 'm1') } },
    deploys: [[{ id: 2, sha: 'm1', state: 'success' }]],
    noBlock: true,
    liveFromRead: 5,
  });
  const result = await withWorkers(mocks, async () => skipResult(await startApproved('not-contained')));

  assert.equal(result.outcome, 'confirmed');
  assert.equal(mocks.liveReads(), 5);
  assert.equal(mocks.seen.comments.length, 0, 'nobody is told');
  assert.equal(mocks.calls.at(-1), 'writeFindingVerification:resolved');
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

function assertBoundedThenUnbounded(seen: boolean[], wait: string): void {
  const firstUnbounded = seen.indexOf(false);
  assert.ok(firstUnbounded > 0, `the ${wait} wait's attempts read ${JSON.stringify(seen)}: bounded first, then unbounded`);
  assert.ok(seen.slice(0, firstUnbounded).every(Boolean), `the bounded ${wait} wait read as bounded on every attempt`);
  assert.ok(seen.slice(firstUnbounded).every((b) => !b), `the ${wait} wait past its bound read as unbounded on every attempt`);
}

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

async function untilState(
  handle: Pick<WorkflowHandle<typeof findingWorkflow>, 'query'>,
  ready: (state: FindingState) => boolean,
  what: string,
  everyMs = 100,
  limitMs = 30_000,
) {
  const deadline = Date.now() + limitMs;
  for (;;) {
    const state = await handle.query(findingStateQuery);
    if (ready(state)) return state;
    if (Date.now() > deadline) assert.fail(`the run never reached ${what}; it is at ${state.step}`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

async function untilRecorded(recorded: () => boolean, what: string, limitMs = 30_000): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (!recorded()) {
    if (Date.now() > deadline) assert.fail(`no mock recorded ${what} within ${limitMs / 1000} s`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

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

async function finalState(handle: { workflowId: string }): Promise<FindingState> {
  return await client.workflow.getHandle(handle.workflowId).query(findingStateQuery);
}

const mergedAtOnce = { [PR_1]: { openPolls: 0, outcome: merged(PR_1, 'm1') } };
const liveAtOnce = [[{ id: 2, sha: 'm1', state: 'success' as const }]];

test('the preview test: a failing check is reported with its measured value, and the run waits on the merge as before', async () => {
  const mocks = lifecycle({ merge: mergedAtOnce, deploys: liveAtOnce, previewPasses: false, previewPolls: 2 });
  let state!: FindingState;
  const result = await withWorkers(mocks, async () => {
    const handle = await startApproved('preview-fails');
    const done = await skipResult(handle);
    state = await finalState(handle);
    return done;
  });

  assert.equal(mocks.seen.previews.length, 3, 'two "not yet" polls, then the preview');
  assert.equal(mocks.seen.reports.length, 1);
  const report = mocks.seen.reports[0];
  assert.equal(report.prUrl, PR_1);
  assert.equal(report.sha, 'head-sha-1');
  assert.equal(report.results?.[0].pass, false);
  assert.equal(report.results?.[0].expected, 'contains "1 axe violation (Fail)"');
  assert.equal(report.results?.[0].measured, '0 occurrences');
  assert.equal(state.previewResult, 'check 1 of 1 fails on the preview; PR marked draft');
  assert.equal(result.outcome, 'resolved');
  assert.ok(mocks.calls.indexOf('reportPreviewChecks') < mocks.calls.indexOf('awaitFixPrMerge:merged'), 'the preview test comes first');
});

test('the preview test: every check passing is reported, and the line says so', async () => {
  const mocks = lifecycle({ merge: mergedAtOnce, deploys: liveAtOnce });
  let state!: FindingState;
  await withWorkers(mocks, async () => {
    const handle = await startApproved('preview-passes');
    const done = await skipResult(handle);
    state = await finalState(handle);
    return done;
  });
  assert.equal(mocks.seen.reports.length, 1);
  assert.equal(mocks.seen.reports[0].results?.[0].pass, true);
  assert.equal(state.previewResult, '1 of 1 check passes on the preview');
});

test('the preview test: a finding with no checks skips the step, waits for no preview and posts nothing', async () => {
  const mocks = lifecycle({ merge: mergedAtOnce, deploys: liveAtOnce, noBlock: true });
  let state!: FindingState;
  await withWorkers(mocks, async () => {
    const handle = await startApproved('preview-skipped');
    const done = await skipResult(handle);
    state = await finalState(handle);
    return done;
  });
  assert.deepEqual(mocks.seen.previews, []);
  assert.deepEqual(mocks.seen.reports, []);
  assert.equal(state.previewResult, 'skipped: the finding has no checks');
});

test('the preview test: a preview that never comes is unmeasured after 30 minutes, and the merge wait goes on', async () => {
  const mocks = lifecycle({ merge: mergedAtOnce, deploys: liveAtOnce, previewNever: true });
  let state!: FindingState;
  const result = await withWorkers(mocks, async () => {
    const handle = await startApproved('preview-never');
    const done = await skipResult(handle);
    state = await finalState(handle);
    return done;
  });
  assert.equal(state.previewResult, 'unmeasured: No Preview deployment of the PR head was ready within 30 minutes.');
  assert.equal(mocks.seen.reports[0].results, null);
  assert.equal(mocks.seen.reports[0].note, 'No Preview deployment of the PR head was ready within 30 minutes.');
  assert.deepEqual(mocks.seen.previewRuns, [], 'no check ran');
  assert.equal(result.outcome, 'resolved');
});

test('the preview test: a build that failed is unmeasured with the reason, not a failed fix', async () => {
  const mocks = lifecycle({ merge: mergedAtOnce, deploys: liveAtOnce, previewFail: 'PreviewFailed' });
  let state!: FindingState;
  const result = await withWorkers(mocks, async () => {
    const handle = await startApproved('preview-build-failed');
    const done = await skipResult(handle);
    state = await finalState(handle);
    return done;
  });
  assert.match(state.previewResult ?? '', /^unmeasured: .*ended failure/);
  assert.equal(mocks.seen.reports[0].results, null);
  assert.equal(result.outcome, 'resolved');
});

test('the preview test: a worker without the bypass secret records the step as unmeasured, and the fix goes on', async () => {
  const mocks = lifecycle({ merge: mergedAtOnce, deploys: liveAtOnce, noBypass: true });
  let state!: FindingState;
  const result = await withWorkers(mocks, async () => {
    const handle = await startApproved('preview-no-bypass');
    const done = await skipResult(handle);
    state = await finalState(handle);
    return done;
  });
  assert.match(state.previewResult ?? '', /^unmeasured: The checks did not run on .*VERCEL_AUTOMATION_BYPASS_SECRET is not set/);
  assert.equal(mocks.seen.previewRuns.length, 1, 'a non-retryable failure is tried once');
  assert.equal(mocks.seen.reports[0].results, null);
  assert.equal(mocks.seen.reports[0].sha, 'head-sha-1');
  assert.equal(result.outcome, 'resolved');
});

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

test('the open-until-verified marker is the exported constant', () => {
  assert.equal(OPEN_UNTIL_VERIFIED_PATCH, 'open-until-verified');
});

test('the verifier cannot reach production or GitHub: its slow phase retries until it can, nobody is told, and the run ends resolved', async () => {
  const mocks = lifecycle({
    merge: { [PR_1]: { openPolls: 0, outcome: merged(PR_1, 'm1') } },
    deploys: [[{ id: 2, sha: 'm1', state: 'success' }]],
  });
  const checks = mocks.findings.runFindingChecks as unknown as (input: RunFindingChecksInput) => Promise<unknown>;
  const readPr = mocks.findings.readFixPr as unknown as (prUrl: string) => Promise<unknown>;
  let checkRuns = 0;
  const prReads: unknown[] = [];
  mocks.findings.readFixPr = async (prUrl: string, options?: { retryAuth?: boolean }) => {
    prReads.push(options);
    if (!options?.retryAuth) throw ApplicationFailure.nonRetryable('GitHub rejected the credential (401).', 'AuthError');
    return readPr(prUrl);
  };
  mocks.findings.runFindingChecks = async (input: RunFindingChecksInput) => {
    if (!input.previewOrigin) {
      checkRuns++;
      if (checkRuns <= 4) throw notYet('https://www.mattpyle.com/scorecard/ answered 503', 'CheckUnavailable');
    }
    return checks(input);
  };
  const result = await withWorkers(mocks, async () => skipResult(await startApproved('slow-verify')));

  assert.equal(result.outcome, 'resolved');
  assert.equal(checkRuns, 5);
  assert.deepEqual(prReads, [undefined, { retryAuth: true }], 'the fast read, then the slow one that retries the credential');
  assert.equal(mocks.seen.comments.length, 0, 'nobody is told');
});

function parksAtVerify(): Script {
  return {
    merge: { [PR_1]: { openPolls: 0, outcome: merged(PR_1, 'm1') }, [PR_2]: { openPolls: 0, outcome: merged(PR_2, 'm2') } },
    deploys: [[{ id: 2, sha: 'm1', state: 'success' }], [{ id: 3, sha: 'm2', state: 'success' }]],
    passes: false,
  };
}

const EventType = proto.temporal.api.enums.v1.EventType;
const TASK_EVENTS: number[] = [
  EventType.EVENT_TYPE_WORKFLOW_TASK_SCHEDULED,
  EventType.EVENT_TYPE_WORKFLOW_TASK_STARTED,
  EventType.EVENT_TYPE_WORKFLOW_TASK_COMPLETED,
  EventType.EVENT_TYPE_WORKFLOW_TASK_FAILED,
  EventType.EVENT_TYPE_WORKFLOW_TASK_TIMED_OUT,
];

async function idle(handle: WorkflowHandle, limitMs = 5_000): Promise<void> {
  const deadline = Date.now() + limitMs;
  let last = 'no history read';
  while (Date.now() < deadline) {
    const events = (await handle.fetchHistory()).events ?? [];
    const lastTask = events.findLast((e) => TASK_EVENTS.includes(e.eventType as number));
    const taskOpen =
      lastTask?.eventType === EventType.EVENT_TYPE_WORKFLOW_TASK_SCHEDULED || lastTask?.eventType === EventType.EVENT_TYPE_WORKFLOW_TASK_STARTED;
    const closed = new Set(
      events
        .map(
          (e) =>
            (
              e.activityTaskCompletedEventAttributes ??
              e.activityTaskFailedEventAttributes ??
              e.activityTaskTimedOutEventAttributes ??
              e.activityTaskCanceledEventAttributes
            )?.scheduledEventId,
        )
        .filter((n) => n != null)
        .map(String),
    );
    const open = events.filter((e) => e.activityTaskScheduledEventAttributes && !closed.has(String(e.eventId)));
    if (!taskOpen && open.length === 0) return;
    last = `${taskOpen ? `workflow task open at event ${lastTask?.eventId}` : 'no open workflow task'}; activities without a result: ${open.map((e) => e.activityTaskScheduledEventAttributes?.activityType?.name).join(', ') || 'none'}`;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`the run did not settle within ${limitMs / 1000} s: ${last}`);
}

async function admitted(workflowId: string, updateIds: string[], limitMs = 10_000): Promise<void> {
  const deadline = Date.now() + limitMs;
  const waiting = new Set(updateIds);
  while (waiting.size > 0 && Date.now() < deadline) {
    for (const updateId of [...waiting]) {
      try {
        await client.connection.withDeadline(Date.now() + 1_000, () =>
          client.workflowService.pollWorkflowExecutionUpdate({
            namespace: client.options.namespace,
            updateRef: { workflowExecution: { workflowId }, updateId },
            identity: 'finding-lifecycle test',
            waitPolicy: { lifecycleStage: proto.temporal.api.enums.v1.UpdateWorkflowExecutionLifecycleStage.UPDATE_WORKFLOW_EXECUTION_LIFECYCLE_STAGE_ADMITTED },
          }),
        );
        waiting.delete(updateId);
      } catch {
      }
    }
    if (waiting.size > 0) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  if (waiting.size > 0) assert.fail(`the server did not admit ${[...waiting].join(', ')} within ${limitMs / 1000} s`);
}

const refusalOf = (err: unknown) => String((err as { cause?: Error }).cause?.message ?? (err as Error).message);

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
    await idle(handle);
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
  await (await worker()).runUntil(
    bounded(
      (async () => {
        await client.workflow.start(findingWorkflow, { workflowId: id, taskQueue: FINDINGS, args: [input('two-updates')] });
        await handle.signal(verdictSignal, APPROVE);
        await handle.signal(fixSignal, FIX);
        await untilState(handle, (s) => s.step === 'parked', 'parked');
        await idle(handle);
      })(),
    ),
  );
  const sent = [
    handle.executeUpdate(resumeUpdate, { args: [{ source: 'console', at: '2026-10-14T09:00:00Z' }], updateId: 'two-updates-resume' }),
    handle.executeUpdate(requestFixUpdate, { args: [{ source: 'cli', at: '2026-10-14T09:00:00Z' }], updateId: 'two-updates-fix' }),
  ];
  for (const one of sent) one.catch(() => undefined);
  await admitted(id, ['two-updates-resume', 'two-updates-fix']);
  const settled = await (await worker()).runUntil(
    bounded(
      (async () => {
        const out = await Promise.allSettled(sent);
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
