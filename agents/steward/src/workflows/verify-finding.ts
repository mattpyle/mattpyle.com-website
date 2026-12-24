import * as wf from '@temporalio/workflow';
import type { checksActivities, findingsActivities } from '../hosted-registry.js';
import {
  fixPrUrl,
  verifyRefusal,
  verifyWorkflowId,
  type VerifyBlockSource,
  type VerifyOutcome,
} from '../lib/findings.js';
import { SLOW_INTERVAL, slowPhaseFor } from '../lib/retry-phases.js';
import { QUEUE_FINDINGS, QUEUE_FINDINGS_CHECKS } from '../lib/task-queues.js';

export const BLOCKLESS_CONFIRM_PATCH = 'verify-blockless-confirm';

const PRODUCTION_ENVIRONMENT = 'Production';

export interface VerifyFindingInput {
  site: string;
  key: string;
  repo: string;
  findingPath: string;
  indexPath: string;
  handoffPath?: string;
  origin: string;
  at: string;
  reason?: string;
  slowRetry?: boolean;
  previewAtMerge?: string;
}

export interface VerifyFindingCheck {
  n: number;
  url: string | string[];
  kind: string;
  pass: boolean;
  expected: string;
  measured: string;
  viewport?: string;
}

export interface VerifyFindingResult {
  site: string;
  key: string;
  outcome: VerifyOutcome;
  block: { url: string | string[]; kind: string; expect: unknown; viewport?: string; status?: number }[];
  checks: VerifyFindingCheck[];
  source: VerifyBlockSource;
  hasBlock: boolean;
  findingCommitSha: string | null;
  ranAt: string | null;
  deploy?: { prUrl: string; mergeSha: string; liveSha: string; deploymentId: number | null };
}

export type VerifyFindingStep = 'reading' | 'checking' | 'writing' | 'done';

export interface VerifyFindingState {
  site: string;
  key: string;
  step: VerifyFindingStep;
}

export const verifyFindingStateQuery = wf.defineQuery<VerifyFindingState>('state');

const GITHUB_PERMANENT = ['AuthError', 'NotFound', 'UnprocessableRequest'];

const reading = wf.proxyActivities<
  Pick<typeof findingsActivities, 'readFinding' | 'readFixPr' | 'readVerifyBlock' | 'readProductionDeploy'>
>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: {
    maximumAttempts: 3,
    nonRetryableErrorTypes: [...GITHUB_PERMANENT, 'FindingMissing', 'FindingMalformed', 'VerifyBlockInvalid'],
  },
});

const checking = wf.proxyActivities<Pick<typeof checksActivities, 'runFindingChecks'>>({
  taskQueue: QUEUE_FINDINGS_CHECKS,
  startToCloseTimeout: '5 minutes',
  heartbeatTimeout: '30 seconds',
  retry: { maximumAttempts: 3, initialInterval: '15 seconds', backoffCoefficient: 4, nonRetryableErrorTypes: ['VerifyCheckBroken'] },
});

const writing = wf.proxyActivities<Pick<typeof findingsActivities, 'writeFindingVerification'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: {
    maximumAttempts: 5,
    initialInterval: '2 seconds',
    backoffCoefficient: 2,
    nonRetryableErrorTypes: [...GITHUB_PERMANENT, 'FindingMissing', 'FindingMalformed', 'FindingMoved'],
  },
});

const slowRetry = { initialInterval: SLOW_INTERVAL, backoffCoefficient: 1 } as const;
const slowReading = wf.proxyActivities<
  Pick<typeof findingsActivities, 'readFinding' | 'readFixPr' | 'readVerifyBlock' | 'readProductionDeploy'>
>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: {
    ...slowRetry,
    nonRetryableErrorTypes: ['NotFound', 'UnprocessableRequest', 'FindingMissing', 'FindingMalformed', 'VerifyBlockInvalid'],
  },
});
const slowChecking = wf.proxyActivities<Pick<typeof checksActivities, 'runFindingChecks'>>({
  taskQueue: QUEUE_FINDINGS_CHECKS,
  startToCloseTimeout: '5 minutes',
  heartbeatTimeout: '30 seconds',
  retry: { ...slowRetry, nonRetryableErrorTypes: ['VerifyCheckBroken'] },
});
const slowWriting = wf.proxyActivities<Pick<typeof findingsActivities, 'writeFindingVerification'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: {
    ...slowRetry,
    nonRetryableErrorTypes: ['NotFound', 'UnprocessableRequest', 'FindingMissing', 'FindingMalformed', 'FindingMoved'],
  },
});

export async function verifyFindingWorkflow(input: VerifyFindingInput): Promise<VerifyFindingResult> {
  const state: VerifyFindingState = { site: input.site, key: input.key, step: 'reading' };
  wf.setHandler(verifyFindingStateQuery, () => state);

  const phases = async <T>(name: string, fast: () => Promise<T>, slow: () => Promise<T>): Promise<T> => {
    try {
      return await fast();
    } catch (err) {
      if (input.slowRetry !== true || !slowPhaseFor(err)) throw err;
      wf.log.warn('fast retries used up; switching to the slow phase', { key: input.key, activity: name, interval: SLOW_INTERVAL });
      return await slow();
    }
  };

  const finding = await phases(
    'readFinding',
    () => reading.readFinding(input.repo, input.findingPath),
    () => slowReading.readFinding(input.repo, input.findingPath, { retryAuth: true }),
  );
  const refusal = verifyRefusal(finding.data);
  if (refusal) {
    throw wf.ApplicationFailure.nonRetryable(`${input.key} is not verified: ${refusal}.`, 'FindingNotVerifiable');
  }
  const pr = await phases(
    'readFixPr',
    () => reading.readFixPr(fixPrUrl(finding.data)),
    () => slowReading.readFixPr(fixPrUrl(finding.data), { retryAuth: true }),
  );
  if (!pr.merged) {
    throw wf.ApplicationFailure.nonRetryable(
      `${input.key} is not verified: ${pr.prUrl} is not merged, so the fix is not on production.`,
      'FixNotMerged',
    );
  }

  const blockInput = { repo: input.repo, findingPath: input.findingPath, findingText: finding.text, origin: input.origin };
  const read = await phases(
    'readVerifyBlock',
    () => reading.readVerifyBlock(blockInput),
    () => slowReading.readVerifyBlock(blockInput),
  );
  const source: VerifyBlockSource = read.source ?? 'handoff';
  const block = read.checks;

  const result: VerifyFindingResult = {
    site: input.site,
    key: input.key,
    outcome: 'unverifiable',
    block,
    checks: [],
    source,
    hasBlock: read.hasBlock,
    findingCommitSha: null,
    ranAt: null,
  };
  if (block.length === 0) {
    if (!wf.patched(BLOCKLESS_CONFIRM_PATCH)) {
      state.step = 'done';
      return result;
    }
    return await confirmByDeploy(input, state, result, pr.prUrl, phases);
  }

  state.step = 'checking';
  const run = await phases(
    'runFindingChecks',
    () => checking.runFindingChecks({ key: input.key, checks: block }),
    () => slowChecking.runFindingChecks({ key: input.key, checks: block }),
  );
  const outcome: 'resolved' | 'reopened' = run.passed ? 'resolved' : 'reopened';

  state.step = 'writing';
  const writeInput = {
    repo: input.repo,
    site: input.site,
    key: input.key,
    findingPath: input.findingPath,
    indexPath: input.indexPath,
    verification: {
      status: outcome,
      at: run.ranAt,
      workflowId: verifyWorkflowId(input.site, input.key, input.at),
      source,
      rows: run.results,
      ...(input.reason ? { reason: input.reason } : {}),
      ...(input.previewAtMerge ? { previewAtMerge: input.previewAtMerge } : {}),
    },
  };
  const written = await phases(
    'writeFindingVerification',
    () => writing.writeFindingVerification(writeInput),
    () => slowWriting.writeFindingVerification({ ...writeInput, retryAuth: true }),
  );

  state.step = 'done';
  return { ...result, outcome, checks: run.results, findingCommitSha: written.commitSha, ranAt: run.ranAt };
}

async function confirmByDeploy(
  input: VerifyFindingInput,
  state: VerifyFindingState,
  result: VerifyFindingResult,
  prUrl: string,
  phases: <T>(name: string, fast: () => Promise<T>, slow: () => Promise<T>) => Promise<T>,
): Promise<VerifyFindingResult> {
  state.step = 'checking';
  const requireLive = input.slowRetry === true ? { requireLive: true } : {};
  const live = await phases(
    'readProductionDeploy',
    () => reading.readProductionDeploy({ prUrl, environment: PRODUCTION_ENVIRONMENT, ...requireLive }),
    () => slowReading.readProductionDeploy({ prUrl, environment: PRODUCTION_ENVIRONMENT, ...requireLive, retryAuth: true }),
  );
  if (!live.contains || !live.mergeSha || !live.liveSha) {
    throw wf.ApplicationFailure.nonRetryable(
      `${input.key} has no check, and its fix could not be confirmed by the deploy: ${live.why} The finding is unchanged.`,
      'FixNotLive',
    );
  }
  const deploy = { prUrl, mergeSha: live.mergeSha, liveSha: live.liveSha };

  state.step = 'writing';
  const writeInput = {
    repo: input.repo,
    site: input.site,
    key: input.key,
    findingPath: input.findingPath,
    indexPath: input.indexPath,
    verification: {
      status: 'resolved' as const,
      at: live.readAt,
      workflowId: verifyWorkflowId(input.site, input.key, input.at),
      source: result.source,
      rows: [],
      deploy,
      ...(input.reason ? { reason: input.reason } : {}),
      ...(input.previewAtMerge ? { previewAtMerge: input.previewAtMerge } : {}),
    },
  };
  const written = await phases(
    'writeFindingVerification',
    () => writing.writeFindingVerification(writeInput),
    () => slowWriting.writeFindingVerification({ ...writeInput, retryAuth: true }),
  );

  state.step = 'done';
  return {
    ...result,
    outcome: 'confirmed',
    findingCommitSha: written.commitSha,
    ranAt: live.readAt,
    deploy: { ...deploy, deploymentId: live.deploymentId },
  };
}
