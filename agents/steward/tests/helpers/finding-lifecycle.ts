import { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { Client, type WorkflowHandle } from '@temporalio/client';
import type { Worker, WorkerOptions } from '@temporalio/worker';
import { ApplicationFailure, Context } from '@temporalio/activity';
import { waitIsBounded } from '../../src/lib/wait-delay.js';
import { ApplicationFailureCategory, type Duration } from '@temporalio/common';
import { bounded, createTestEnv } from './test-env.js';
import { createFindingsWorkers } from './findings-workers.js';
import { workflowBundle } from './workflow-bundle.js';
import { settings, skipVerdictMeasure } from './verdict-measure.js';
import {
  findingStateQuery,
  findingWorkflow,
  fixSignal,
  verdictSignal,
  type FindingState,
  type FindingWorkflowInput,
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
import { fixChildActivities } from './fix-child.js';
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
import { DEFECT_FINDING, DEFECT_KEY, FIXING_FINDING, ORIGIN } from './finding-fixtures.js';

export const FINDINGS = 'steward-findings';
export const SITE_REPO = 'mattpyle/mattpyle.com-website';
export const PR_1 = `https://github.com/${SITE_REPO}/pull/401`;
export const PR_2 = `https://github.com/${SITE_REPO}/pull/402`;
export const PREVIEW = 'https://mattpyle-com-website-abc123-mattpyles-projects.vercel.app';
const CHECK: VerifyCheck = { url: `${ORIGIN}/scorecard/`, kind: 'text', expect: { contains: '1 axe violation (Fail)' } };

export let env: TestWorkflowEnvironment;
export let client: Client;

export function useServer(): void {
  beforeEach(async () => {
    env = await createTestEnv();
    client = new Client({ connection: env.connection, namespace: env.namespace });
  }, { timeout: 120_000 });

  afterEach(async () => {
    await env?.teardown();
  });
}

export function skipResult(handle: { workflowId: string }) {
  return env.client.workflow.getHandle<typeof findingWorkflow>(handle.workflowId).result();
}

export function notYet(message: string, type: string, nextRetryDelay?: Duration): ApplicationFailure {
  return ApplicationFailure.create({ message, type, nonRetryable: false, category: ApplicationFailureCategory.BENIGN, nextRetryDelay });
}

export interface Script {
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
  previewSkipped?: boolean;
  previewFail?: string;
  noBypass?: boolean;
  noBlock?: boolean;
  liveContains?: boolean;
  liveFromRead?: number;
}

export function lifecycle(script: Script) {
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
    closeFixNotice: async () => ({ closed: [] }),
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
      if (script.previewSkipped) return { origin: null, deploymentId: null, sha: 'head-sha-1' };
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

export async function withWorkers<T>(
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

export function input(id: string): FindingWorkflowInput {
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

export const APPROVE: FindingVerdict = { status: 'approved', reason: 'Real.', source: 'cli', at: '2026-10-13T18:00:00Z' };
export const FIX = { source: 'cli' as const, at: '2026-10-13T18:05:00Z' };

export async function startApproved(id: string) {
  const handle = await client.workflow.start(findingWorkflow, {
    workflowId: `finding/mattpyle-com/lifecycle-${id}`,
    taskQueue: FINDINGS,
    args: [input(id)],
  });
  await handle.signal(verdictSignal, APPROVE);
  await handle.signal(fixSignal, FIX);
  return handle;
}

export const merged = (prUrl: string, mergeSha: string): FixPrOutcome => ({ prUrl, state: 'merged', mergeSha, at: '2026-10-13T20:00:00Z' });

export async function untilState(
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

export async function untilRecorded(recorded: () => boolean, what: string, limitMs = 30_000): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (!recorded()) {
    if (Date.now() > deadline) assert.fail(`no mock recorded ${what} within ${limitMs / 1000} s`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
