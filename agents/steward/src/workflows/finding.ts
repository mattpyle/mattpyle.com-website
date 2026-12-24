import * as wf from '@temporalio/workflow';
import type { checksActivities, findingsActivities, fixActivities, watchActivities } from '../hosted-registry.js';
import type { AwaitFixPrMergeOptions, FindingSettings, FixIssue, FixPrOutcome, ProductionDeploy, ReportPreviewChecksInput } from '../activities/findings.js';
import type { WatchFindingResult } from '../activities/findings-watch.js';
import {
  NO_PREVIEW_NOTE,
  PREVIEW_SKIPPED_LINE,
  findingHandoffPath,
  type FixReviewSection,
  type PreviewDraftAction,
  fixAttemptWorkflowId,
  fixBranch,
  fixParkResumeRefusal,
  fixWorkflowId,
  isFindingVerdict,
  isFixParkKind,
  parkComment,
  parkCommentMarker,
  parkLine,
  parkMoves,
  parkTakesFix,
  parsePrUrl,
  previewResultLine,
  recutCapReason,
  recutCauseLine,
  recutNote,
  rejectedAtParkLine,
  resolvedAtVerdict,
  type FixNoticeCause,
  waitExpiredComment,
  verdictMeasureLine,
  verdictMeasurePassed,
  verdictSourceWrites,
  verifyStamp,
  verifyWorkflowId,
  type FindingPark,
  type FindingParkKind,
  type FindingParkStage,
  type FindingVerdict,
  type FixParkKind,
  type VerdictMeasure,
  type Verification,
  type PreviewChecksReport,
  type PreviewEarlierResult,
  type RecutCause,
  type VerifyOutcome,
} from '../lib/findings.js';
import { dispatchWorkflowId } from '../lib/fix-dispatch.js';
import { FIX_REVIEW_LIMIT, FIX_REVIEW_WORKFLOW_OPTIONS } from '../lib/fix-review.js';
import { isArgusRunId, type LookResolvedBy } from '../lib/finding-look.js';
import { SLOW_INTERVAL, slowPhaseFor } from '../lib/retry-phases.js';
import { fixAttemptWorkflow, type FixAttemptResult } from './fix-attempt.js';
import { fixFindingWorkflow } from './fix-finding.js';
import { releaseSlotSignal, slotGrantSignal, widenSlotSignal } from './fix-dispatch.js';
import { verifyFindingWorkflow } from './verify-finding.js';
import { QUEUE_FINDINGS, QUEUE_FINDINGS_CHECKS, QUEUE_FINDINGS_WATCH, QUEUE_HEAVY } from '../lib/task-queues.js';

export const ACTION_ADAPTER_PATCH = 'fixer-action-adapter';

export const AUTO_FIX_PATCH = 'fixer-auto-fix';

export const VERIFIER_HOSTED_PATCH = 'verifier-hosted';

export const FIX_DISPATCH_PATCH = 'fix-dispatch';

export const PREVIEW_TEST_PATCH = 'fix-preview-test';

export const VERDICT_MEASURE_PATCH = 'verdict-measure';

export const SETTINGS_AT_USE_PATCH = 'settings-at-use';

export const PARKED_ISSUE_REREAD_PATCH = 'parked-issue-reread';

export const OPEN_UNTIL_VERIFIED_PATCH = 'open-until-verified';

export const FAILURE_PARKS_PATCH = 'failure-parks';

export const FIXER_REOPEN_PATCH = 'fixer-reopen';

export const FIX_LOG_ENTRY_PATCH = 'fix-log-entry';

export const FIX_LOG_CONFIRM_PATCH = 'fix-log-confirm';

export const FIX_LOG_NO_CONFIRM_PATCH = 'fix-log-no-confirm';

export const FIX_CHILD_PATCH = 'fix-child';

export const FIX_RECUT_CAP_PATCH = 'recut-cap';

export const FIX_SLOT_WIDEN_PATCH = 'fix-slot-widen';

export const FIX_REVIEW_SEQUENTIAL_PATCH = 'fix-review-sequential';

export const FIX_NOTICE_CLOSE_PATCH = 'fix-notice-close';

export const RECUT_LIMIT = 2;

const REOPEN_LIMIT = 3;

const REOPEN_REST = '1 day';
const REOPEN_REST_MS = 24 * 60 * 60 * 1000;

const DEPLOY_REWAIT = '15 minutes';

const PARKED_REREAD = '1 day';

const PREVIEW_WAIT = '30 minutes';

const SLOT_RESEND = '6 hours';

const PRODUCTION_ENVIRONMENT = 'Production';

const PREVIEW_ENVIRONMENT = 'Preview';

export type FindingStopAfter = 'verdict' | 'resolved';

export interface FindingWorkflowInput {
  site: string;
  key: string;
  repo: string;
  findingPath: string;
  indexPath: string;
  stopAfter?: FindingStopAfter;
  handoffPath?: string;
  branch?: string;
  origin?: string;
  waitsForPerson?: boolean;
  verdict?: FindingVerdict;
}

type LifecycleInput = Required<Omit<FindingWorkflowInput, 'verdict'>>;

export type FindingOutcome =
  | 'verdict'
  | 'rejected'
  | VerifyOutcome
  | 'merge-timeout'
  | 'deploy-timeout'
  | 'verify-failed'
  | 'closed';

export interface FindingWorkflowResult {
  site: string;
  key: string;
  verdict: FindingVerdict;
  commitSha: string | null;
  outcome?: FindingOutcome;
  note?: string;
  prUrl?: string | null;
  mergeSha?: string | null;
  liveSha?: string | null;
  verifyWorkflowId?: string | null;
  fixAttempts?: number;
}

export type FindingStep =
  | 'waiting-verdict'
  | 'reading-settings'
  | 'measuring'
  | 'waiting-fix'
  | 'waiting-slot'
  | 'fixing'
  | 'testing-preview'
  | 'reviewing-fix'
  | 'writing-fix-log'
  | 'marking-ready'
  | 'waiting-merge'
  | 'waiting-deploy'
  | 'verifying'
  | 'confirming-fix-log'
  | 'parked'
  | 'watching'
  | 'recording-look'
  | 'done';

export interface FindingState {
  site: string;
  key: string;
  status: 'waiting' | 'writing' | 'held' | 'done';
  verdict: FindingVerdict | null;
  commitSha: string | null;
  stopAfter?: FindingStopAfter;
  step?: FindingStep;
  prUrl?: string | null;
  issueUrl?: string | null;
  issueAttempt?: number;
  issueCommented?: boolean;
  fixAttempts?: number;
  lastFixError?: string | null;
  waitsForPerson?: boolean;
  slotPaths?: string[];
  previewResult?: string | null;
  previewSha?: string | null;
  previewTests?: number;
  retestRequested?: boolean;
  verdictMeasure?: string | null;
  parked?: FindingPark | null;
  waitNote?: string | null;
  verifyWorkflowId?: string | null;
  watchingSince?: string | null;
  watchIssues?: number;
  lookRun?: string | null;
  fixLogEntry?: string | null;
  fixDraft?: string | null;
  fixLogConfirm?: string | null;
  fixWorkflowId?: string | null;
  fixResult?: string | null;
  fixClosedUnmerged?: boolean;
  issueClose?: string | null;
  noticeClose?: string | null;
}

export interface FixRequest {
  source: 'cli' | 'reconcile';
  at: string;
}

export interface RetestRequest {
  source: 'cli';
  at: string;
}

export interface RetestAccepted {
  prUrl: string;
  testedSha: string | null;
  test: number;
}

export interface VerdictRecorded {
  verdict: FindingVerdict;
  commitSha: string | null;
  first: boolean;
  stopAfter: FindingStopAfter;
}

export interface ResumeRequest {
  source: 'cli' | 'console';
  at: string;
}

export interface ResumeAccepted {
  stage: FindingParkStage;
  attempt: number;
}

export interface FixUpdateRequest {
  source: 'cli' | 'console';
  at: string;
}

export interface FixAccepted {
  attempt: number;
  priorIssueUrl?: string | null;
  priorPrUrl?: string | null;
  priorFixWorkflowId?: string | null;
}

export const FIX_ENDS_AT_VERDICT = 'This run ends at the verdict, so it opens no fix.';
export const FIX_NO_VERDICT = 'The run has no verdict yet: approve the finding first.';
const BEFORE_FIX: ReadonlyArray<FindingState['step']> = ['waiting-verdict', 'reading-settings', 'measuring'];

export interface MeasureNowRequest {
  source: 'cli' | 'console';
  at: string;
}

export interface LookRequest {
  result: 'fixed';
  run: string;
  at: string;
  source: 'argus';
}

export interface LookRecorded {
  workflowId: string;
  by: LookResolvedBy;
  resolvedRun: string | null;
  commitSha: string | null;
}

export interface MeasureNowAccepted {
  workflowId: string;
  issued: 'again';
}

export const VERDICT_WRITE_FAILED = 'VerdictWriteFailed';
const VERDICT_CANCELLED = 'The run was cancelled before the verdict was written.';
export const LOOK_WRITE_FAILED = 'LookWriteFailed';
const LOOK_CANCELLED = 'The run was cancelled before the look was recorded; read the finding file on main.';
export const LOOK_BUSY = "Argus's look is being recorded: the run ends with it.";

export const verdictSignal = wf.defineSignal<[FindingVerdict]>('verdict');
export const verdictUpdate = wf.defineUpdate<VerdictRecorded, [FindingVerdict]>('record-verdict');
export const retestUpdate = wf.defineUpdate<RetestAccepted, [RetestRequest]>('retest');
export const fixSignal = wf.defineSignal<[FixRequest]>('fix');
export const resumeUpdate = wf.defineUpdate<ResumeAccepted, [ResumeRequest]>('resume');
export const requestFixUpdate = wf.defineUpdate<FixAccepted, [FixUpdateRequest]>('request-fix');
export const measureNowUpdate = wf.defineUpdate<MeasureNowAccepted, [MeasureNowRequest]>('measure-now');
export const lookUpdate = wf.defineUpdate<LookRecorded, [LookRequest]>('record-look');
export const findingStateQuery = wf.defineQuery<FindingState>('state');

const GITHUB_PERMANENT_FOR_WAITS = ['NotFound', 'UnprocessableRequest'];
const GITHUB_PERMANENT = ['AuthError', ...GITHUB_PERMANENT_FOR_WAITS];

const WRITE_PERMANENT = [
  ...GITHUB_PERMANENT,
  'FindingMissing',
  'FindingMalformed',
  'FindingMoved',
  'FindingNotFixable',
  'UnknownSite',
];

const DURABLE_RETRY = { initialInterval: '2 seconds', backoffCoefficient: 2, maximumInterval: '15 minutes' } as const;
const DURABLE_BOUND = '7 days';

const writing = wf.proxyActivities<
  Pick<
    typeof findingsActivities,
    | 'writeFindingVerdict'
    | 'writeFindingReturned'
    | 'writeFindingFix'
    | 'openFixIssue'
    | 'readSiteAutoFix'
    | 'requestFixSlot'
    | 'closeConflictingFixPr'
    | 'writeFindingVerdictMeasure'
    | 'writeFindingLook'
  >
>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  scheduleToCloseTimeout: DURABLE_BOUND,
  retry: { ...DURABLE_RETRY, nonRetryableErrorTypes: WRITE_PERMANENT },
});

const commenting = wf.proxyActivities<Pick<typeof findingsActivities, 'commentOnFixPr'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: {
    maximumAttempts: 5,
    initialInterval: '2 seconds',
    backoffCoefficient: 2,
    nonRetryableErrorTypes: WRITE_PERMANENT,
  },
});

const BOUNDED = {
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: { maximumAttempts: 5, initialInterval: '2 seconds', backoffCoefficient: 2 },
} as const;
const noticing = wf.proxyActivities<Pick<typeof findingsActivities, 'openFixNotice'>>({
  ...BOUNDED,
  retry: { ...BOUNDED.retry, nonRetryableErrorTypes: [...WRITE_PERMANENT, 'FixNoticeInvalid'] },
  cancellationType: wf.ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
});
const closingNotice = wf.proxyActivities<Pick<typeof findingsActivities, 'closeFixNotice'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '30 seconds',
  scheduleToCloseTimeout: '2 minutes',
  retry: { initialInterval: '2 seconds', backoffCoefficient: 2, nonRetryableErrorTypes: WRITE_PERMANENT },
});
const closingIssue = wf.proxyActivities<Pick<typeof findingsActivities, 'closeFixIssue'>>({
  ...BOUNDED,
  retry: { ...BOUNDED.retry, nonRetryableErrorTypes: WRITE_PERMANENT },
});
const parkReading = wf.proxyActivities<Pick<typeof findingsActivities, 'readFindingSettings'>>({
  ...BOUNDED,
  retry: { ...BOUNDED.retry, nonRetryableErrorTypes: GITHUB_PERMANENT_FOR_WAITS },
});
const slowFixWriting = wf.proxyActivities<Pick<typeof findingsActivities, 'writeFindingFix'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: {
    initialInterval: SLOW_INTERVAL,
    backoffCoefficient: 1,
    nonRetryableErrorTypes: [...GITHUB_PERMANENT_FOR_WAITS, 'FindingMissing', 'FindingMalformed', 'FindingMoved', 'FindingNotFixable'],
  },
});

const FIX_LOG_PERMANENT = [...GITHUB_PERMANENT, 'ModelKeyMissing', 'ModelRequestRefused', 'FixLogEntryInvalid', 'FixLogEntryWithheld', 'FindingNotInLog', 'FindingMissing', 'FindingMalformed', 'FixLogBriefMissing'];
const drafting = wf.proxyActivities<Pick<typeof findingsActivities, 'draftFixLogEntry'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '5 minutes',
  scheduleToCloseTimeout: '15 minutes',
  heartbeatTimeout: '2 minutes',
  retry: { maximumAttempts: 3, initialInterval: '10 seconds', backoffCoefficient: 2, nonRetryableErrorTypes: FIX_LOG_PERMANENT },
});
const committingEntry = wf.proxyActivities<Pick<typeof findingsActivities, 'commitFixLogEntry'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: { maximumAttempts: 3, initialInterval: '5 seconds', backoffCoefficient: 2, nonRetryableErrorTypes: [...GITHUB_PERMANENT, 'FindingMalformed'] },
});

const confirmingEntry = wf.proxyActivities<Pick<typeof findingsActivities, 'openFixLogConfirmation'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '2 minutes',
  retry: { maximumAttempts: 3, initialInterval: '10 seconds', backoffCoefficient: 2, nonRetryableErrorTypes: [...GITHUB_PERMANENT, 'FindingMissing', 'FindingMalformed', 'FixLogEntryInvalid'] },
});
const checkingConfirmation = wf.proxyActivities<Pick<typeof findingsActivities, 'readFixLogConfirmationChecks'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: { maximumAttempts: 3, initialInterval: '10 seconds', backoffCoefficient: 2, nonRetryableErrorTypes: GITHUB_PERMANENT },
});
const mergingConfirmation = wf.proxyActivities<Pick<typeof findingsActivities, 'mergeFixLogConfirmation'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '2 minutes',
  retry: { maximumAttempts: 3, initialInterval: '10 seconds', backoffCoefficient: 2, nonRetryableErrorTypes: GITHUB_PERMANENT },
});
export const FIX_LOG_CONFIRM_BOUND_MS = 30 * 60_000;
const FIX_LOG_CONFIRM_POLL_MS = 60_000;

const awaitingPr = wf.proxyActivities<Pick<typeof findingsActivities, 'awaitFixPr'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  scheduleToCloseTimeout: '60 minutes',
  retry: {
    initialInterval: '1 minute',
    backoffCoefficient: 1,
    nonRetryableErrorTypes: GITHUB_PERMANENT_FOR_WAITS,
  },
});

const looking = wf.proxyActivities<Pick<typeof findingsActivities, 'findFixPr'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  scheduleToCloseTimeout: DURABLE_BOUND,
  retry: { ...DURABLE_RETRY, nonRetryableErrorTypes: GITHUB_PERMANENT_FOR_WAITS },
});

const CHECKS_READ_PERMANENT = [...GITHUB_PERMANENT, 'FindingMissing', 'FindingMalformed', 'VerifyBlockInvalid'];

const readingChecks = wf.proxyActivities<Pick<typeof findingsActivities, 'readFinding' | 'readVerifyBlock'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: { maximumAttempts: 3, nonRetryableErrorTypes: CHECKS_READ_PERMANENT },
});

const readingAtVerdict = wf.proxyActivities<Pick<typeof findingsActivities, 'readFinding' | 'readVerifyBlock'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  scheduleToCloseTimeout: DURABLE_BOUND,
  retry: { ...DURABLE_RETRY, nonRetryableErrorTypes: CHECKS_READ_PERMANENT },
});

const previewing = wf.proxyActivities<Pick<typeof findingsActivities, 'awaitPrPreview'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  scheduleToCloseTimeout: PREVIEW_WAIT,
  retry: {
    initialInterval: '30 seconds',
    backoffCoefficient: 1,
    nonRetryableErrorTypes: [...GITHUB_PERMANENT_FOR_WAITS, 'PreviewFailed', 'FindingMalformed'],
  },
});

const checking = wf.proxyActivities<Pick<typeof checksActivities, 'runFindingChecks'>>({
  taskQueue: QUEUE_FINDINGS_CHECKS,
  startToCloseTimeout: '5 minutes',
  heartbeatTimeout: '30 seconds',
  retry: {
    maximumAttempts: 3,
    initialInterval: '15 seconds',
    backoffCoefficient: 4,
    nonRetryableErrorTypes: ['VerifyCheckBroken', 'PreviewBypassMissing'],
  },
});

const measuring = wf.proxyActivities<Pick<typeof checksActivities, 'runFindingChecks'>>({
  taskQueue: QUEUE_FINDINGS_CHECKS,
  startToCloseTimeout: '15 minutes',
  heartbeatTimeout: '30 seconds',
  retry: { maximumAttempts: 2, initialInterval: '30 seconds', nonRetryableErrorTypes: ['VerifyCheckBroken'] },
});

const reporting = wf.proxyActivities<Pick<typeof findingsActivities, 'reportPreviewChecks'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: {
    maximumAttempts: 5,
    initialInterval: '2 seconds',
    backoffCoefficient: 2,
    nonRetryableErrorTypes: [...GITHUB_PERMANENT, 'FindingMalformed'],
  },
});

const reviewer = wf.proxyActivities<Pick<typeof fixActivities, 'fixReview'>>(FIX_REVIEW_WORKFLOW_OPTIONS);

const prHolding = wf.proxyActivities<Pick<typeof findingsActivities, 'holdFixPr' | 'writeFixPrComment'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: {
    maximumAttempts: 5,
    initialInterval: '2 seconds',
    backoffCoefficient: 2,
    nonRetryableErrorTypes: [...GITHUB_PERMANENT, 'FindingMalformed'],
  },
});

const SETTLE_PERMANENT = [...GITHUB_PERMANENT_FOR_WAITS, 'FindingMalformed'];

const readying = wf.proxyActivities<Pick<typeof findingsActivities, 'settleReview'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  scheduleToCloseTimeout: DURABLE_BOUND,
  retry: { ...DURABLE_RETRY, nonRetryableErrorTypes: SETTLE_PERMANENT },
});

const readyingOnCancel = wf.proxyActivities<Pick<typeof findingsActivities, 'settleReview'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  scheduleToCloseTimeout: '5 minutes',
  retry: { initialInterval: '2 seconds', backoffCoefficient: 2, maximumInterval: '30 seconds', nonRetryableErrorTypes: SETTLE_PERMANENT },
});

const merging = wf.proxyActivities<Pick<typeof findingsActivities, 'awaitFixPrMerge'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  scheduleToCloseTimeout: '30 days',
  retry: {
    initialInterval: '5 minutes',
    backoffCoefficient: 1,
    nonRetryableErrorTypes: [...GITHUB_PERMANENT_FOR_WAITS, 'FindingMalformed'],
  },
});

const deploying = wf.proxyActivities<Pick<typeof findingsActivities, 'awaitProductionDeploy'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  scheduleToCloseTimeout: '24 hours',
  retry: {
    initialInterval: '2 minutes',
    backoffCoefficient: 1,
    nonRetryableErrorTypes: GITHUB_PERMANENT_FOR_WAITS,
  },
});

const mergingOn = wf.proxyActivities<Pick<typeof findingsActivities, 'awaitFixPrMerge'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: {
    initialInterval: '5 minutes',
    backoffCoefficient: 1,
    nonRetryableErrorTypes: [...GITHUB_PERMANENT_FOR_WAITS, 'FindingMalformed'],
  },
});

const deployingOn = wf.proxyActivities<Pick<typeof findingsActivities, 'awaitProductionDeploy'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: {
    initialInterval: DEPLOY_REWAIT,
    backoffCoefficient: 1,
    nonRetryableErrorTypes: GITHUB_PERMANENT_FOR_WAITS,
  },
});

const slowWriting = wf.proxyActivities<Pick<typeof findingsActivities, 'writeFindingReturned'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: {
    initialInterval: SLOW_INTERVAL,
    backoffCoefficient: 1,
    nonRetryableErrorTypes: [...GITHUB_PERMANENT_FOR_WAITS, 'FindingMissing', 'FindingMalformed', 'FindingMoved'],
  },
});

const settling = wf.proxyActivities<Pick<typeof findingsActivities, 'readFindingSettings'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  scheduleToCloseTimeout: '30 days',
  retry: {
    initialInterval: '10 seconds',
    backoffCoefficient: 2,
    maximumInterval: '15 minutes',
    nonRetryableErrorTypes: GITHUB_PERMANENT_FOR_WAITS,
  },
});

const watching = wf.proxyActivities<Pick<typeof watchActivities, 'watchFinding'>>({
  taskQueue: QUEUE_FINDINGS_WATCH,
  startToCloseTimeout: '15 minutes',
  heartbeatTimeout: '30 seconds',
  scheduleToCloseTimeout: '30 days',
  retry: {
    initialInterval: '15 minutes',
    backoffCoefficient: 1,
    maximumInterval: '2 days',
  },
});

function isFindingMoved(err: unknown): boolean {
  return err instanceof wf.ActivityFailure && err.cause instanceof wf.ApplicationFailure && err.cause.type === 'FindingMoved';
}

function isTimeout(err: unknown): boolean {
  return err instanceof wf.ActivityFailure && (err.retryState === 'TIMEOUT' || err.cause instanceof wf.TimeoutFailure);
}

function endedOnBound(err: unknown): boolean {
  return err instanceof wf.ActivityFailure && err.retryState === 'TIMEOUT';
}

function gaveUp(err: unknown): boolean {
  return err instanceof wf.ActivityFailure && (err.retryState === 'NON_RETRYABLE_FAILURE' || err.retryState === 'MAXIMUM_ATTEMPTS_REACHED');
}

async function durable<T>(call: () => Promise<T>): Promise<T> {
  for (;;) {
    try {
      return await call();
    } catch (err) {
      if (!endedOnBound(err) || !wf.patched(FAILURE_PARKS_PATCH)) throw err;
      wf.log.warn('a durable call ran out its bound; issuing it again', { error: describeError(err) });
    }
  }
}

function failureType(err: unknown): string | null {
  let current: unknown = err;
  for (let depth = 0; current instanceof Error && depth < 6; depth++) {
    if (current instanceof wf.ApplicationFailure && current.type) return current.type;
    current = (current as Error).cause;
  }
  return null;
}

function describeError(err: unknown): string {
  let current: unknown = err;
  let best = '';
  for (let depth = 0; current instanceof Error && depth < 6; depth++) {
    if (current.message && !/^(Activity task failed|Child Workflow execution failed)$/.test(current.message)) {
      best = current.message;
    }
    current = (current as Error).cause;
  }
  return best || (err instanceof Error ? err.message : String(err));
}

function fullStop(text: string): string {
  return text.endsWith('.') ? text : `${text}.`;
}

function nowIso(): string {
  return new Date(Date.now()).toISOString();
}

function reopenLine(bounds: number, now: number = Date.now()): string {
  if (bounds >= REOPEN_LIMIT) return `${REOPEN_LIMIT} fix attempts in a row got no PR, so the run waits for a person's fix.`;
  if (bounds === REOPEN_LIMIT - 1) {
    const at = new Date(now + REOPEN_REST_MS).toISOString().slice(0, 16).replace('T', ' ');
    return `${bounds} fix attempts in a row got no PR, so a third starts at ${at} UTC.`;
  }
  return 'The run asks the fixer again now.';
}

export async function findingWorkflow(input: FindingWorkflowInput): Promise<FindingWorkflowResult> {
  if (input.stopAfter !== undefined && input.stopAfter !== 'verdict' && input.stopAfter !== 'resolved') {
    throw wf.ApplicationFailure.nonRetryable(
      `stopAfter "${String(input.stopAfter)}" is not a stop point this workflow knows.`,
      'UnknownStopPoint',
    );
  }
  if (input.stopAfter === 'resolved' && (!input.handoffPath || !input.branch || !input.origin)) {
    throw wf.ApplicationFailure.nonRetryable(
      'stopAfter "resolved" needs handoffPath, branch and origin in the input.',
      'UnknownStopPoint',
    );
  }

  const state: FindingState = {
    site: input.site,
    key: input.key,
    status: 'waiting',
    verdict: input.verdict !== undefined && isFindingVerdict(input.verdict) ? input.verdict : null,
    commitSha: null,
    stopAfter: input.stopAfter,
    step: 'waiting-verdict',
    prUrl: null,
    issueUrl: null,
    fixAttempts: 0,
    lastFixError: null,
  };

  wf.setHandler(findingStateQuery, () => state);

  wf.setHandler(verdictSignal, (verdict) => {
    if (!isFindingVerdict(verdict)) {
      wf.log.warn('ignoring a malformed verdict signal', { key: input.key });
      return;
    }
    if (state.verdict) {
      wf.log.info('ignoring a later verdict; the first one stands', {
        key: input.key,
        first: `${state.verdict.status}/${state.verdict.source}`,
        later: `${verdict.status}/${verdict.source}`,
      });
      return;
    }
    state.verdict = verdict;
  });

  const fix = { requested: false };
  const fixAsk = { waiting: false };
  wf.setHandler(fixSignal, (request) => {
    if (fixAsk.waiting) {
      wf.log.info('ignoring a fix signal: a request-fix Update already waits for the run', { key: input.key, at: request?.at });
      return;
    }
    const accepting =
      state.stopAfter === 'resolved' &&
      state.verdict?.status === 'approved' &&
      (state.step === 'waiting-verdict' ||
        state.step === 'reading-settings' ||
        state.step === 'measuring' ||
        state.step === 'waiting-fix');
    if (!accepting) {
      wf.log.info('ignoring a fix signal', { key: input.key, step: state.step, at: request?.at });
      return;
    }
    fix.requested = true;
  });

  const slot: Slot = { ticket: 0, granted: false, active: false, dispatched: false };
  wf.setHandler(slotGrantSignal, (grant) => {
    if (slot.active && grant?.ticket === slot.ticket) slot.granted = true;
  });

  const retest: Retest = { open: false, requested: false, prUrl: null, testedSha: null };
  wf.setHandler(
    retestUpdate,
    (): RetestAccepted => {
      retest.requested = true;
      state.retestRequested = true;
      return { prUrl: retest.prUrl as string, testedSha: retest.testedSha, test: (state.previewTests ?? 0) + 1 };
    },
    {
      validator: (request: RetestRequest): void => {
        const refusal = retestRefusal(state, retest, request);
        if (refusal) throw new Error(refusal);
      },
    },
  );

  const resume = { requested: false };
  const rejection: ParkRejection = { verdict: null, done: false, failed: null };
  const gate: GatePark = { open: false, replaced: false };
  const look: ArgusLook = { request: null, answer: null, failed: null };
  const asks: ParkAsks = { resume, fix, rejection, gate, look, fixAsk };
  wf.setHandler(
    resumeUpdate,
    (): ResumeAccepted => {
      resume.requested = true;
      return { stage: (state.parked as FindingPark).stage, attempt: state.fixAttempts ?? 0 };
    },
    {
      validator: (request: ResumeRequest): void => {
        const refusal = resumeRefusal(state, asks, request);
        if (refusal) throw new Error(refusal);
      },
    },
  );
  const takeFix = (): FixAccepted => {
    fix.requested = true;
    return {
      attempt: (state.fixAttempts ?? 0) + 1,
      priorIssueUrl: state.issueUrl ?? null,
      priorPrUrl: state.prUrl ?? null,
      priorFixWorkflowId: state.fixWorkflowId ?? null,
    };
  };
  wf.setHandler(
    requestFixUpdate,
    (request: FixUpdateRequest): FixAccepted | Promise<FixAccepted> => {
      if (!BEFORE_FIX.includes(state.step)) return takeFix();
      fixAsk.waiting = true;
      return wf.condition(() => !BEFORE_FIX.includes(state.step)).then(() => {
        fixAsk.waiting = false;
        const refusal = requestFixRefusal(state, asks, request);
        if (refusal) throw wf.ApplicationFailure.nonRetryable(refusal, 'FixRefused');
        return takeFix();
      });
    },
    {
      validator: (request: FixUpdateRequest): void => {
        const refusal = requestFixRefusal(state, asks, request);
        if (!refusal) return;
        const type = refusal === FIX_ENDS_AT_VERDICT ? 'EndsAtVerdict' : refusal === FIX_NO_VERDICT ? 'NoVerdict' : 'FixRefused';
        throw wf.ApplicationFailure.nonRetryable(refusal, type);
      },
    },
  );

  const measure = { requested: false };
  wf.setHandler(
    measureNowUpdate,
    (): MeasureNowAccepted => {
      measure.requested = true;
      return { workflowId: wf.workflowInfo().workflowId, issued: 'again' };
    },
    {
      validator: (request: MeasureNowRequest): void => {
        const refusal = measureNowRefusal(state, measure, rejection, look, request);
        if (refusal) throw new Error(refusal);
      },
    },
  );

  const write: { failed: string | null } = { failed: null };
  wf.setHandler(
    verdictUpdate,
    async (verdict): Promise<VerdictRecorded> => {
      if (gate.open && state.parked?.stage === 'verdict') {
        state.verdict = verdict;
        write.failed = null;
        gate.replaced = true;
        try {
          await wf.condition(() => state.status === 'done' || write.failed !== null);
        } catch (err) {
          if (!wf.isCancellation(err)) throw err;
          throw wf.ApplicationFailure.nonRetryable(VERDICT_CANCELLED, VERDICT_WRITE_FAILED);
        }
        if (state.status !== 'done') throw wf.ApplicationFailure.nonRetryable(String(write.failed), VERDICT_WRITE_FAILED);
        return { verdict, commitSha: state.commitSha, first: true, stopAfter: input.stopAfter ?? 'resolved' };
      }
      if (rejectsAtPark(state, verdict)) {
        rejection.verdict = verdict;
        rejection.done = false;
        rejection.failed = null;
        try {
          await wf.condition(() => rejection.done || rejection.failed !== null);
        } catch (err) {
          if (!wf.isCancellation(err)) throw err;
          throw wf.ApplicationFailure.nonRetryable(VERDICT_CANCELLED, VERDICT_WRITE_FAILED);
        }
        if (!rejection.done) throw wf.ApplicationFailure.nonRetryable(String((rejection as ParkRejection).failed), VERDICT_WRITE_FAILED);
        return { verdict, commitSha: state.commitSha, first: true, stopAfter: input.stopAfter ?? 'resolved' };
      }
      const first = state.verdict === null;
      if (first) state.verdict = verdict;
      try {
        await wf.condition(() => state.status === 'done' || write.failed !== null);
      } catch (err) {
        if (!wf.isCancellation(err)) throw err;
        throw wf.ApplicationFailure.nonRetryable(VERDICT_CANCELLED, VERDICT_WRITE_FAILED);
      }
      if (state.status !== 'done') {
        throw wf.ApplicationFailure.nonRetryable(write.failed as string, VERDICT_WRITE_FAILED);
      }
      return { verdict: state.verdict as FindingVerdict, commitSha: state.commitSha, first, stopAfter: input.stopAfter ?? 'resolved' };
    },
    {
      validator: (verdict: FindingVerdict): void => {
        const refusal = verdictRefusal(state, verdict, asks);
        if (refusal) throw new Error(refusal);
      },
    },
  );

  wf.setHandler(
    lookUpdate,
    async (request): Promise<LookRecorded> => {
      look.request = request;
      look.answer = null;
      look.failed = null;
      try {
        await wf.condition(() => look.answer !== null || look.failed !== null);
      } catch (err) {
        if (!wf.isCancellation(err)) throw err;
        throw wf.ApplicationFailure.nonRetryable(LOOK_CANCELLED, LOOK_WRITE_FAILED);
      }
      const settled = look as ArgusLook;
      if (settled.answer) return settled.answer;
      const failed = settled.failed as LookFailure;
      throw wf.ApplicationFailure.nonRetryable(failed.message, failed.type);
    },
    {
      validator: (request: LookRequest): void => {
        const refusal = lookRefusal(state, asks, request);
        if (refusal) throw new Error(refusal);
      },
    },
  );

  const holdAtGate = async (stage: 'verdict' | 'settings', reason: string): Promise<void> => {
    const back = state.step;
    resume.requested = false;
    gate.replaced = false;
    gate.open = true;
    const parked: FindingPark = { kind: 'error', stage, reason, since: nowIso(), moves: parkMoves(input.key, stage), prUrl: null, commentError: null };
    state.parked = parked;
    state.step = 'parked';
    if (stage === 'verdict') state.status = 'held';
    wf.upsertMemo({ waitsFor: parkLine(parked) });
    wf.log.info('parked', { key: input.key, kind: parked.kind, stage });
    await wf.condition(() => resume.requested || gate.replaced);
    resume.requested = false;
    gate.replaced = false;
    gate.open = false;
    write.failed = null;
    state.parked = null;
    state.step = back;
    wf.upsertMemo({ waitsFor: undefined });
  };

  const settingsAtGate = async () => {
    for (;;) {
      try {
        return await durable(() =>
          settling.readFindingSettings({ repo: input.repo, site: input.site, key: input.key, findingPath: input.findingPath }),
        );
      } catch (err) {
        if (!gaveUp(err) || !wf.patched(FAILURE_PARKS_PATCH)) throw err;
        await holdAtGate('settings', fullStop(`The site's settings could not be read: ${describeError(err)}`));
      }
    }
  };

  await wf.condition(() => state.verdict !== null);
  let verdict = state.verdict as unknown as FindingVerdict;

  if (verdictSourceWrites(verdict.source)) {
    for (;;) {
      state.status = 'writing';
      let written;
      try {
        const writes = verdict;
        written = await durable(() =>
          writing.writeFindingVerdict({
            repo: input.repo,
            site: input.site,
            key: input.key,
            findingPath: input.findingPath,
            indexPath: input.indexPath,
            status: writes.status,
            reason: writes.reason,
            at: writes.at,
            source: writes.source,
          }),
        );
      } catch (err) {
        write.failed = wf.isCancellation(err)
          ? VERDICT_CANCELLED
          : `The verdict was not written: ${describeError(err)}`;
        if (wf.isCancellation(err) || !gaveUp(err) || !wf.patched(FAILURE_PARKS_PATCH)) {
          await wf.CancellationScope.nonCancellable(() => wf.condition(() => wf.allHandlersFinished() || fixAsk.waiting));
          throw err;
        }
        if (isFindingMoved(err)) {
          const settings = await settingsAtGate();
          if (settings.status === 'resolved' || settings.status === 'rejected') {
            state.status = 'held';
            state.step = 'done';
            await wf.condition(wf.allHandlersFinished);
            return {
              site: input.site,
              key: input.key,
              verdict,
              commitSha: null,
              outcome: 'closed',
              note: `Closed at its verdict: the finding file says ${settings.status}, so the ${verdict.status} verdict was not written.`,
            };
          }
        }
        await holdAtGate('verdict', fullStop(`The ${verdict.status} verdict was not written: ${describeError(err)}`));
        verdict = state.verdict as FindingVerdict;
        if (!verdictSourceWrites(verdict.source)) break;
        continue;
      }
      state.commitSha = written.commitSha;
      break;
    }
  }
  state.status = 'done';
  await wf.condition(() => wf.allHandlersFinished() || fixAsk.waiting);

  const base = { site: input.site, key: input.key, verdict, commitSha: state.commitSha };

  if (verdict.status === 'approved' && wf.patched(SETTINGS_AT_USE_PATCH)) {
    state.step = 'reading-settings';
    const settings = await settingsAtGate();
    state.stopAfter = settings.stopAfter;
    if (settings.stopAfter !== 'resolved' || !settings.origin) {
      if (settings.watch === true) return await watchProduction(input, state, base, rejection, measure, look);
      state.step = 'done';
      await wf.condition(wf.allHandlersFinished);
      return base;
    }
    const atUse: LifecycleInput = {
      ...input,
      stopAfter: 'resolved',
      origin: settings.origin,
      handoffPath: input.handoffPath ?? findingHandoffPath(input.site, input.key),
      branch: input.branch ?? fixBranch(input.key),
      waitsForPerson: false,
    };
    return await lifecycle(atUse, state, base, fix, slot, retest, resume, rejection, true);
  }

  if (input.stopAfter === 'verdict') {
    state.step = 'done';
    await wf.condition(wf.allHandlersFinished);
    return base;
  }
  if (verdict.status === 'rejected') {
    state.step = 'done';
    await wf.condition(wf.allHandlersFinished);
    return { ...base, outcome: 'rejected', note: 'Rejected at the gate.' };
  }
  if (input.stopAfter !== 'resolved') {
    state.step = 'done';
    await wf.condition(wf.allHandlersFinished);
    return base;
  }

  return await lifecycle(input as LifecycleInput, state, base, fix, slot, retest, resume, rejection, false);
}

interface ParkAt {
  kind: FindingParkKind;
  stage: FindingParkStage;
  reason: string;
}

interface ParkRejection {
  verdict: FindingVerdict | null;
  done: boolean;
  failed: string | null;
}

interface GatePark {
  open: boolean;
  replaced: boolean;
}

interface LookFailure {
  message: string;
  type: string;
}

interface ArgusLook {
  request: LookRequest | null;
  answer: LookRecorded | null;
  failed: LookFailure | null;
}

interface ParkAsks {
  resume: { requested: boolean };
  fix: { requested: boolean };
  rejection: ParkRejection;
  gate: GatePark;
  look: ArgusLook;
  fixAsk: { waiting: boolean };
}

function rejectsAtPark(state: FindingState, verdict: FindingVerdict): boolean {
  const atPark = state.step === 'parked' && state.parked?.stage !== 'verdict';
  return (atPark || state.step === 'watching') && verdict.status === 'rejected' && state.verdict?.status === 'approved';
}

function measureNowRefusal(
  state: FindingState,
  measure: { requested: boolean },
  rejection: ParkRejection,
  look: ArgusLook,
  request: MeasureNowRequest,
): string | null {
  if (!request || (request.source !== 'cli' && request.source !== 'console') || typeof request.at !== 'string') {
    return 'The measure-now request is malformed.';
  }
  if (look.request) return LOOK_BUSY;
  if (state.step !== 'watching') return `The run is not watching production: it is at ${state.step ?? 'an unknown step'}.`;
  if (rejection.verdict) return 'A rejection is being written: the run ends with it.';
  if (measure.requested) return 'A measurement is already asked for.';
  return null;
}

async function watchProduction(
  input: FindingWorkflowInput,
  state: FindingState,
  base: Pick<FindingWorkflowResult, 'site' | 'key' | 'verdict' | 'commitSha'>,
  rejection: ParkRejection,
  measure: { requested: boolean },
  look: ArgusLook,
): Promise<FindingWorkflowResult> {
  state.step = 'watching';
  state.watchingSince = nowIso();
  state.watchIssues = 0;
  const identity = { repo: input.repo, site: input.site, key: input.key, findingPath: input.findingPath };
  const finish = async (result: FindingWorkflowResult): Promise<FindingWorkflowResult> => {
    state.step = 'done';
    await wf.condition(wf.allHandlersFinished);
    return result;
  };

  const settleLook = (settled: WatchFindingResult): void => {
    const request = look.request;
    if (!request) return;
    look.request = null;
    const workflowId = wf.workflowInfo().workflowId;
    if (settled.outcome === 'resolved') {
      const by: LookResolvedBy = settled.look === undefined ? 'watch' : settled.look === request.run ? 'look' : 'elsewhere';
      look.answer = { workflowId, by, resolvedRun: settled.look ?? null, commitSha: settled.commitSha };
    } else if (settled.outcome === 'decided' && settled.status === 'resolved') {
      look.answer = { workflowId, by: 'elsewhere', resolvedRun: null, commitSha: null };
    } else if (settled.outcome === 'decided') {
      look.failed = {
        message: `The finding file ${settled.status ? `says ${settled.status}` : 'is missing'}, so the look is not written.`,
        type: 'FindingMoved',
      };
    }
  };

  const recordLook = async (request: LookRequest): Promise<FindingWorkflowResult | null> => {
    state.step = 'recording-look';
    state.lookRun = request.run;
    const workflowId = wf.workflowInfo().workflowId;
    let written: { by: LookResolvedBy; resolvedRun: string | null; commitSha: string | null };
    try {
      written = await durable(() =>
        writing.writeFindingLook({
          repo: input.repo,
          site: input.site,
          key: input.key,
          findingPath: input.findingPath,
          indexPath: input.indexPath,
          run: request.run,
          by: workflowId,
        }),
      );
    } catch (err) {
      look.request = null;
      if (wf.isCancellation(err)) {
        look.failed = { message: LOOK_CANCELLED, type: LOOK_WRITE_FAILED };
        throw err;
      }
      const type = failureType(err) ?? LOOK_WRITE_FAILED;
      const why = describeError(err);
      if (type === 'FindingMoved' || type === 'FindingMissing') {
        look.failed = { message: why, type };
        return await finish({ ...base, outcome: 'closed', note: `Closed while it recorded Argus's look ${request.run}: ${why}` });
      }
      look.failed = { message: `The look was not recorded: ${why}`, type };
      state.step = 'watching';
      state.lookRun = null;
      return null;
    }
    look.request = null;
    look.answer = { workflowId, ...written };
    const commit = written.commitSha ? ` (commit ${written.commitSha.slice(0, 7)})` : '';
    const note =
      written.by === 'look'
        ? `Resolved by Argus's look ${request.run}${commit}.`
        : written.by === 'watch'
          ? `Resolved by its own watch before Argus's look ${request.run} was written.`
          : `Resolved elsewhere${written.resolvedRun ? ` (run ${written.resolvedRun})` : ''} before Argus's look ${request.run} was written.`;
    return await finish({ ...base, outcome: 'resolved', note });
  };

  const watchLoop = async (): Promise<FindingWorkflowResult> => {
    for (;;) {
      measure.requested = false;
      if (look.request) {
        const ended = await recordLook(look.request);
        if (ended) return ended;
        continue;
      }
      state.watchIssues = (state.watchIssues ?? 0) + 1;
      const settled = await wf.CancellationScope.cancellable(
        async (): Promise<WatchFindingResult | 'measure' | 'reject' | 'look' | 'timeout'> => {
          const watch = watching.watchFinding(identity);
          const asked = wf
            .condition(() => measure.requested || rejection.verdict !== null || look.request !== null)
            .then(() => (rejection.verdict ? ('reject' as const) : measure.requested ? ('measure' as const) : ('look' as const)));
          try {
            return await Promise.race([watch, asked]);
          } catch (err) {
            if (isTimeout(err)) return 'timeout';
            throw err;
          } finally {
            watch.catch(() => undefined);
            asked.catch(() => undefined);
            wf.CancellationScope.current().cancel();
          }
        },
      );

      if (settled === 'timeout' || settled === 'measure' || settled === 'look') continue;
      if (settled === 'reject' || (settled.outcome === 'stopped' && rejection.verdict)) {
        const verdict = rejection.verdict as FindingVerdict;
        let commitSha: string | null = null;
        try {
          if (verdictSourceWrites(verdict.source)) {
            commitSha = (
              await durable(() =>
                writing.writeFindingVerdict({
                  repo: input.repo,
                  site: input.site,
                  key: input.key,
                  findingPath: input.findingPath,
                  indexPath: input.indexPath,
                  status: verdict.status,
                  reason: verdict.reason,
                  at: verdict.at,
                  source: verdict.source,
                }),
              )
            ).commitSha;
          }
        } catch (err) {
          if (wf.isCancellation(err)) throw err;
          rejection.failed = `The rejection was not written: ${describeError(err)}`;
          rejection.verdict = null;
          if (settled !== 'reject') return await finish(base);
          continue;
        }
        state.verdict = verdict;
        state.commitSha = commitSha;
        rejection.done = true;
        rejection.verdict = null;
        return await finish({ ...base, verdict, commitSha, outcome: 'rejected', note: 'Rejected while it watched production.' });
      }

      if (rejection.verdict) {
        rejection.failed = `The finding was ${settled.outcome === 'resolved' ? 'resolved' : 'decided'} before the rejection was written.`;
        rejection.verdict = null;
      }
      if (settled.outcome === 'stopped' && look.request) continue;
      settleLook(settled);
      if (settled.outcome === 'resolved') {
        const commit = settled.commitSha ? ` (commit ${settled.commitSha.slice(0, 7)})` : '';
        if (settled.look !== undefined) {
          return await finish({ ...base, outcome: 'resolved', note: `Resolved by Argus's look ${settled.look}, read from the finding file${commit}.` });
        }
        return await finish({ ...base, outcome: 'resolved', note: `Resolved by its own watch: every check passed on production${commit}.` });
      }
      if (settled.outcome === 'decided') {
        return await finish({
          ...base,
          outcome: 'closed',
          note: `Closed while it watched production: the finding file ${settled.status ? `says ${settled.status}` : 'is missing or decided'}.`,
        });
      }
      return await finish(base);
    }
  };

  try {
    return await watchLoop();
  } catch (err) {
    if (!wf.isCancellation(err)) throw err;
    await wf.CancellationScope.nonCancellable(() => wf.condition(wf.allHandlersFinished));
    throw err;
  }
}

function otherAsk(asks: ParkAsks, mine: 'resume' | 'fix' | 'reject' | 'verdict'): string | null {
  if (mine !== 'resume' && asks.resume.requested) return 'A resume is already asked for: the run runs its stage again first.';
  if (asks.gate.replaced) return 'A new verdict is already asked for: the run writes it first.';
  if (mine !== 'fix' && asks.fix.requested) return 'A new fix attempt is already asked for.';
  if (mine !== 'reject' && asks.rejection.verdict) return 'A rejection is already being written: the run ends with it.';
  if (asks.look.request) return LOOK_BUSY;
  return null;
}

function lookRefusal(state: FindingState, asks: ParkAsks, request: LookRequest): string | null {
  if (!request || typeof request !== 'object') return 'The look is malformed.';
  if (request.result !== 'fixed') {
    return `The look's result ${JSON.stringify(String(request.result).slice(0, 40))} is not one this run takes: only fixed.`;
  }
  if (request.source !== 'argus' || typeof request.at !== 'string') return 'The look is malformed.';
  if (!isArgusRunId(request.run)) {
    return `The look's run ${JSON.stringify(String(request.run).slice(0, 40))} is not an Argus run identifier such as 2026-11-26T0830Z.`;
  }
  if (asks.look.request) return "A look is already being recorded: the run ends with it.";
  if (state.step !== 'watching') return `The run is not watching production: it is at ${state.step ?? 'an unknown step'}.`;
  if (asks.rejection.verdict) return 'A rejection is being written: the run ends with it.';
  return null;
}

function resumeRefusal(state: FindingState, asks: ParkAsks, request: ResumeRequest): string | null {
  if (!request || (request.source !== 'cli' && request.source !== 'console') || typeof request.at !== 'string') {
    return 'The resume request is malformed.';
  }
  if (state.step !== 'parked' || !state.parked) return `The run is not parked: it is at ${state.step ?? 'an unknown step'}.`;
  if (asks.resume.requested) return 'A resume is already asked for.';
  const atFix = fixParkResumeRefusal(state.parked.stage);
  if (atFix) return atFix;
  return otherAsk(asks, 'resume');
}

function requestFixRefusal(state: FindingState, asks: ParkAsks, request: FixUpdateRequest): string | null {
  if (!request || (request.source !== 'cli' && request.source !== 'console') || typeof request.at !== 'string') {
    return 'The fix request is malformed.';
  }
  if (asks.gate.open) {
    return state.parked?.stage === 'verdict'
      ? 'The verdict is not written yet: send resume, or a new verdict.'
      : "The run cannot read its site's settings yet: send resume so it reads them again.";
  }
  if (state.stopAfter !== 'resolved') return FIX_ENDS_AT_VERDICT;
  if (!state.verdict) return FIX_NO_VERDICT;
  if (state.verdict.status !== 'approved') return 'The verdict is rejected, so there is nothing to fix.';
  if (asks.fix.requested) return 'A fix is already asked for.';
  if (asks.fixAsk.waiting) return 'A fix is already asked for: the run takes it once it waits for a fix.';
  const pr = state.prUrl ?? 'the fix PR';
  switch (state.step) {
    case 'waiting-fix':
      return null;
    case 'parked':
      if (state.parked?.stage === 'settings') return "The run cannot read its site's settings: send resume so it reads them again.";
      if (state.parked?.stage === 'record') {
        return `${pr} is open, but its fix record is not written: send resume so the run writes it and goes on, or reject the finding.`;
      }
      if (state.parked && !parkTakesFix(state.parked.stage)) {
        return `${pr} is not merged and may still be open: close it, then send resume so the run reads it closed.`;
      }
      return otherAsk(asks, 'fix');
    case 'waiting-verdict':
    case 'reading-settings':
    case 'measuring':
      return null;
    case 'testing-preview':
    case 'reviewing-fix':
    case 'writing-fix-log':
    case 'marking-ready':
    case 'waiting-merge':
      return `${pr} is open: close it, and the run goes back to waiting for a fix.`;
    case 'waiting-deploy':
      return `${pr} is merged, and the run waits for production to serve it.`;
    case 'verifying':
      return `The run is verifying ${pr} on production now.`;
    case 'confirming-fix-log':
      return `${pr} is verified, and the run is completing its fix log entry: ask again once it parks.`;
    case 'waiting-slot':
    case 'fixing':
      if (state.step === 'fixing' && state.fixResult && state.prUrl) {
        return `${state.prUrl} is open, and the run is writing its fix record: once it waits on the merge, close the PR and the run goes back to waiting for a fix.`;
      }
      return `A fix is in flight: the run is at ${state.step}${state.issueUrl ? ` with ${state.issueUrl}` : ''}${state.step === 'fixing' && state.fixWorkflowId && !state.fixResult ? `, child ${state.fixWorkflowId}; cancel it to stop the fix` : ''}.`;
    case 'done':
      return resolvedAtVerdict(state.verdictMeasure)
        ? `The run resolved the finding at its verdict (${state.verdictMeasure}), so there is nothing to fix.`
        : 'The run has ended.';
    default:
      return `The run is at ${state.step ?? 'an unknown step'}, not waiting for a fix.`;
  }
}

interface Retest {
  open: boolean;
  requested: boolean;
  prUrl: string | null;
  testedSha: string | null;
}

function verdictRefusal(state: FindingState, verdict: FindingVerdict, asks: ParkAsks): string | null {
  if (!isFindingVerdict(verdict)) return 'The verdict is malformed.';
  if (asks.gate.open) {
    if (state.parked?.stage === 'verdict') return otherAsk(asks, 'verdict');
    if (state.verdict && state.verdict.status !== verdict.status) {
      return `The run cannot read its site's settings: send resume first, then the ${verdict.status} verdict once it reads them.`;
    }
    return null;
  }
  if (asks.look.request && verdict.status === 'rejected') return LOOK_BUSY;
  if (rejectsAtPark(state, verdict)) {
    if (asks.rejection.verdict) return 'A rejection is already being written: the run ends with it.';
    return otherAsk(asks, 'reject');
  }
  if (state.verdict && state.verdict.status !== verdict.status) {
    return `A verdict is already recorded: ${state.verdict.status} (source ${state.verdict.source}).`;
  }
  return null;
}

function retestRefusal(state: FindingState, retest: Retest, request: RetestRequest): string | null {
  if (!request || request.source !== 'cli' || typeof request.at !== 'string') return 'The retest request is malformed.';
  if (state.stopAfter !== 'resolved') return 'This run ends at the verdict, so it has no fix PR to test.';
  if (state.step === 'testing-preview') return `A preview test of ${state.prUrl ?? 'the fix PR'} is running now.`;
  if (state.step === 'reviewing-fix' || state.step === 'marking-ready') {
    return `Steward has not finished with ${state.prUrl ?? 'the fix PR'}: the run is at ${state.step}. Ask again once it waits for the merge.`;
  }
  if (state.step !== 'waiting-merge' || !state.prUrl) {
    return `The finding has no open fix PR: the run is at ${state.step ?? 'an unknown step'}.`;
  }
  if (state.previewResult === PREVIEW_SKIPPED_LINE && !retest.open) return 'The finding has no checks, so there is nothing to test.';
  if (!retest.open) return `The run cannot test ${state.prUrl} again: it has no preview test on this attempt.`;
  if (retest.requested) return `A retest of ${state.prUrl} is already asked for.`;
  return null;
}

interface PreviewOutcome {
  sha: string | null;
  origin?: string;
  hasChecks: boolean;
  noPreview?: true;
  failed: boolean;
  measured: boolean;
  line: string;
}

function previewPassed(tested: PreviewOutcome): boolean {
  return !tested.hasChecks || tested.noPreview === true || (tested.measured && !tested.failed);
}

interface Slot {
  ticket: number;
  granted: boolean;
  active: boolean;
  dispatched: boolean;
}

async function lifecycle(
  input: LifecycleInput,
  state: FindingState,
  base: Pick<FindingWorkflowResult, 'site' | 'key' | 'verdict' | 'commitSha'>,
  fix: { requested: boolean },
  slot: Slot,
  retest: Retest,
  resume: { requested: boolean },
  rejection: ParkRejection,
  atUse: boolean,
): Promise<FindingWorkflowResult> {
  let fixAttempts = 0;
  let reviewSetting = false;
  let lastPreview: ReportPreviewChecksInput | null = null;
  let lastDraft: PreviewDraftAction | null = null;
  const end = (outcome: FindingOutcome, note: string, extra: Partial<FindingWorkflowResult> = {}): FindingWorkflowResult => {
    state.step = 'done';
    return { ...base, outcome, note, prUrl: state.prUrl ?? null, fixAttempts, ...extra };
  };
  const workflowId = wf.workflowInfo().workflowId;

  const takeSlot = async (ticket: number, extraPaths: string[]): Promise<void> => {
    slot.ticket = ticket;
    slot.granted = false;
    slot.active = true;
    slot.dispatched = false;
    const request = {
      repo: input.repo,
      site: input.site,
      key: input.key,
      findingPath: input.findingPath,
      workflowId,
      ticket,
      at: nowIso(),
      ...(extraPaths.length > 0 ? { extraPaths } : {}),
    };
    const requested = await durable(() => writing.requestFixSlot(request));
    state.slotPaths = requested.paths;
    if (!requested.dispatched) return;
    slot.dispatched = true;
    while (!(await wf.condition(() => slot.granted, SLOT_RESEND))) {
      const again = await durable(() => writing.requestFixSlot({ ...request, at: nowIso() }));
      if (!again.dispatched) return;
    }
  };

  const widenSlot = async (files: string[]): Promise<void> => {
    if (!slot.active || !slot.dispatched || !wf.patched(FIX_SLOT_WIDEN_PATCH)) return;
    const held = state.slotPaths ?? [];
    if (files.every((path) => held.includes(path))) return;
    try {
      await wf
        .getExternalWorkflowHandle(dispatchWorkflowId(input.site))
        .signal(widenSlotSignal, { workflowId, ticket: slot.ticket, paths: files });
      state.slotPaths = [...new Set([...held, ...files])].sort();
    } catch (err) {
      if (wf.isCancellation(err)) throw err;
      wf.log.warn('the slot widen did not reach the dispatcher', { key: input.key, error: describeError(err) });
    }
  };

  const release = async (reason: string): Promise<void> => {
    if (!slot.active) return;
    slot.active = false;
    slot.granted = false;
    if (!slot.dispatched) return;
    try {
      await wf
        .getExternalWorkflowHandle(dispatchWorkflowId(input.site))
        .signal(releaseSlotSignal, { workflowId, ticket: slot.ticket, reason });
    } catch (err) {
      wf.log.warn('the slot release did not reach the dispatcher', { key: input.key, reason, error: describeError(err) });
    }
  };

  const testOnPreview = async (prUrl: string, earlier: PreviewEarlierResult[], reviewing = false): Promise<PreviewOutcome> => {
    state.step = 'testing-preview';
    state.previewResult = null;
    state.retestRequested = false;
    state.previewTests = (state.previewTests ?? 0) + 1;
    lastPreview = null;
    lastDraft = null;
    let previewOrigin: string | undefined;
    const report = async (result: PreviewChecksReport): Promise<PreviewOutcome> => {
      const line = previewResultLine(result);
      state.previewResult = line;
      state.previewSha = result.sha;
      lastPreview = { ...result, key: input.key, earlier: [...earlier] };
      try {
        lastDraft = (await reporting.reportPreviewChecks({ ...result, key: input.key, earlier, ...(reviewing ? { holdReady: true as const } : {}) })).action ?? null;
      } catch (err) {
        if (wf.isCancellation(err)) throw err;
        state.previewResult = `${line} (the PR comment failed: ${describeError(err)})`;
      }
      const failed = result.results !== null && result.results.some((row) => !row.pass);
      return { sha: result.sha, ...(previewOrigin ? { origin: previewOrigin } : {}), hasChecks: true, ...(result.noPreview ? { noPreview: true } : {}), failed, measured: result.results !== null, line };
    };
    const unmeasured = (note: string, sha: string | null = null): Promise<PreviewOutcome> =>
      report({ prUrl, sha, results: null, note });

    let checks;
    try {
      const finding = await readingChecks.readFinding(input.repo, input.findingPath);
      checks = (
        await readingChecks.readVerifyBlock({
          repo: input.repo,
          findingPath: input.findingPath,
          findingText: finding.text,
          origin: input.origin,
        })
      ).checks;
    } catch (err) {
      if (wf.isCancellation(err)) throw err;
      return await unmeasured(`The finding's checks could not be read: ${describeError(err)}.`);
    }
    if (checks.length === 0) {
      state.previewResult = PREVIEW_SKIPPED_LINE;
      state.previewSha = null;
      const skipped: PreviewOutcome = { sha: null, hasChecks: false, failed: false, measured: false, line: PREVIEW_SKIPPED_LINE };
      if (!reviewing) return skipped;
      try {
        const seen = await previewing.awaitPrPreview({ prUrl, environment: PREVIEW_ENVIRONMENT });
        state.previewSha = seen.sha;
        return { ...skipped, sha: seen.sha, ...(seen.origin === null ? {} : { origin: seen.origin }) };
      } catch (err) {
        if (wf.isCancellation(err)) throw err;
        return skipped;
      }
    }

    let preview;
    try {
      preview = await previewing.awaitPrPreview({ prUrl, environment: PREVIEW_ENVIRONMENT });
    } catch (err) {
      if (wf.isCancellation(err)) throw err;
      return await unmeasured(
        isTimeout(err) ? `No ${PREVIEW_ENVIRONMENT} deployment of the PR head was ready within ${PREVIEW_WAIT}.` : describeError(err),
      );
    }

    if (preview.origin === null) return await report({ prUrl, sha: preview.sha, results: null, note: NO_PREVIEW_NOTE, noPreview: true });
    previewOrigin = preview.origin;

    let results;
    try {
      results = (await checking.runFindingChecks({ key: input.key, checks, previewOrigin: preview.origin })).results;
    } catch (err) {
      if (wf.isCancellation(err)) throw err;
      return await unmeasured(`The checks did not run on ${preview.origin}: ${describeError(err)}.`, preview.sha);
    }

    return await report({ prUrl, sha: preview.sha, results, note: null });
  };

  const writeFixLogEntry = async (prUrl: string, measuredSha: string | null): Promise<{ done: boolean; testedSha: string | null }> => {
    state.step = 'writing-fix-log';
    state.fixLogEntry = null;
    try {
      const draft = await drafting.draftFixLogEntry({ repo: input.repo, findingPath: input.findingPath, key: input.key, prUrl });
      if (draft.state === 'exists') {
        state.fixLogEntry = `${draft.path} is already on the PR branch`;
        return { done: true, testedSha: null };
      }
      const commit = await committingEntry.commitFixLogEntry({
        prUrl,
        key: draft.key,
        path: draft.path,
        text: draft.text,
      });
      const removed = draft.removed ?? [];
      const noteLine =
        removed.length === 0
          ? ''
          : `; removed ${removed.length} sentence${removed.length === 1 ? '' : 's'} the reviewer still objected to: ${removed
              .map((r) => `"${r.sentence.length > 100 ? `${r.sentence.slice(0, 100)}...` : r.sentence}" (${r.rule})`)
              .join(', ')}`;
      if (commit.state === 'moved') {
        state.fixLogEntry = `${draft.path} not written: the PR branch moved while it was committed`;
        return { done: false, testedSha: null };
      }
      if (commit.state === 'exists') {
        state.fixLogEntry = `${draft.path} is already on the PR branch${noteLine}`;
        return { done: true, testedSha: null };
      }
      state.fixLogEntry = `${draft.path} written as ${(commit.sha ?? '').slice(0, 7)}${noteLine}`;
      return { done: true, testedSha: measuredSha !== null && commit.parent === measuredSha ? commit.sha : null };
    } catch (err) {
      if (wf.isCancellation(err)) throw err;
      state.fixLogEntry = `not written: ${describeError(err)}`;
      wf.log.warn('the fix log entry was not written; the merge wait goes on', { key: input.key, error: state.fixLogEntry });
      return { done: false, testedSha: null };
    }
  };

  const confirmFixLogEntry = async (prUrl: string): Promise<void> => {
    state.step = 'confirming-fix-log';
    state.fixLogConfirm = null;
    const deadline = Date.now() + FIX_LOG_CONFIRM_BOUND_MS;
    try {
      const opened = await confirmingEntry.openFixLogConfirmation({ repo: input.repo, findingPath: input.findingPath, key: input.key, prUrl });
      if (opened.state === 'skipped') {
        state.fixLogConfirm = `skipped: ${opened.reason}`;
        return;
      }
      if (opened.state === 'merged') {
        state.fixLogConfirm = `${opened.path} confirmed in ${opened.prUrl}, merged as ${opened.mergeSha.slice(0, 7)}`;
        return;
      }
      const left = (why: string): void => {
        state.fixLogConfirm = `left open: ${opened.prUrl}: ${why}`;
        wf.log.warn('the fix log confirmation is left open for a person', { key: input.key, pr: opened.prUrl, why });
      };
      let passing = 0;
      for (;;) {
        const checks = await checkingConfirmation.readFixLogConfirmationChecks({ repo: opened.repo, headSha: opened.headSha });
        if (checks.state === 'failing') return left(`checks failed: ${checks.failing.join(', ')}`);
        passing = checks.state === 'passing' ? passing + 1 : 0;
        if (passing >= 2) break;
        if (Date.now() + FIX_LOG_CONFIRM_POLL_MS > deadline) {
          return left(`the checks did not pass twice in a row within ${FIX_LOG_CONFIRM_BOUND_MS / 60_000} minutes`);
        }
        await wf.sleep(FIX_LOG_CONFIRM_POLL_MS);
      }
      const merged = await mergingConfirmation.mergeFixLogConfirmation({
        repo: opened.repo,
        prNumber: opened.prNumber,
        branch: opened.branch,
        expectedHeadSha: opened.headSha,
        path: opened.path,
      });
      if (!merged.merged) return left(`${merged.condition}: ${merged.detail}`);
      state.fixLogConfirm = `${opened.path} confirmed in ${opened.prUrl}, merged as ${merged.mergeSha.slice(0, 7)}`;
    } catch (err) {
      if (wf.isCancellation(err)) throw err;
      state.fixLogConfirm = `failed: ${describeError(err)}`;
      wf.log.warn('the fix log confirmation failed; the run goes on', { key: input.key, error: state.fixLogConfirm });
    }
  };

  const mergeOrRetest = async (
    prUrl: string,
    options: AwaitFixPrMergeOptions,
    unbounded: boolean,
  ): Promise<FixPrOutcome | 'retest'> => {
    retest.open = true;
    try {
      return await wf.CancellationScope.cancellable(async () => {
        const merge = (unbounded ? mergingOn : merging).awaitFixPrMerge(prUrl, options);
        const asked = wf.condition(() => retest.requested).then(() => 'retest' as const);
        try {
          return await Promise.race([merge, asked]);
        } finally {
          merge.catch(() => undefined);
          asked.catch(() => undefined);
          wf.CancellationScope.current().cancel();
        }
      });
    } finally {
      retest.open = false;
    }
  };

  const measureAtVerdict = async (): Promise<'resolved' | 'hold' | 'fix'> => {
    state.step = 'measuring';
    const unmeasured = (reason: string): VerdictMeasure => ({ at: nowIso(), workflowId, rows: null, reason });
    let measure: VerdictMeasure | null = null;
    let checks;
    try {
      const finding = await durable(() => readingAtVerdict.readFinding(input.repo, input.findingPath));
      checks = (
        await durable(() =>
          readingAtVerdict.readVerifyBlock({
            repo: input.repo,
            findingPath: input.findingPath,
            findingText: finding.text,
            origin: input.origin,
          }),
        )
      ).checks;
    } catch (err) {
      if (wf.isCancellation(err)) throw err;
      measure = unmeasured(`its checks could not be read: ${describeError(err)}`);
    }
    if (!measure && checks) {
      if (checks.length === 0) measure = unmeasured('the finding has no checks');
      else {
        try {
          const run = await measuring.runFindingChecks({ key: input.key, checks });
          measure = { at: run.ranAt, workflowId, rows: run.results, reason: null };
        } catch (err) {
          if (wf.isCancellation(err)) throw err;
          measure = unmeasured(`the checks did not run on production: ${describeError(err)}`);
        }
      }
    }
    const taken = measure as VerdictMeasure;
    const line = verdictMeasureLine(taken);
    state.verdictMeasure = line;
    const passed = verdictMeasurePassed(taken);
    const verification: Verification | null = passed
      ? { status: 'resolved', at: taken.at, workflowId, source: 'finding', rows: taken.rows ?? [], atVerdict: true }
      : null;
    try {
      await durable(() =>
        writing.writeFindingVerdictMeasure({
          repo: input.repo,
          key: input.key,
          findingPath: input.findingPath,
          indexPath: input.indexPath,
          measure: taken,
          ...(verification ? { verification } : {}),
        }),
      );
    } catch (err) {
      if (wf.isCancellation(err)) throw err;
      if (isFindingMoved(err)) {
        state.verdictMeasure = `${line} (not written: the finding moved)`;
        state.lastFixError = describeError(err);
        return 'hold';
      }
      state.verdictMeasure = `${line} (not written: ${describeError(err)})`;
      if (passed) {
        state.lastFixError = `Every check passed at the verdict, but the resolve was not written: ${describeError(err)}`;
        return 'hold';
      }
      return 'fix';
    }
    return passed ? 'resolved' : 'fix';
  };

  const waitAtUse = async (held: boolean): Promise<FindingWorkflowResult | null> => {
    if (fix.requested) return null;
    const personsTurn = Boolean(state.issueUrl) || state.fixClosedUnmerged === true;
    if (personsTurn || slot.active) {
      if (personsTurn && !slot.active && wf.patched(PARKED_ISSUE_REREAD_PATCH)) {
        for (;;) {
          if (await wf.condition(() => fix.requested, PARKED_REREAD)) return null;
          const read = await settingsAtUse();
          if (!('settings' in read)) return read.ended;
          const { settings } = read;
          if (settings.status === 'resolved' || settings.status === 'rejected') {
            return end(
              'closed',
              `Closed while it waited for a fix: the finding file says ${settings.status}.` +
                (state.issueUrl ? ` Its fix issue ${state.issueUrl} is left as it is.` : ''),
            );
          }
          if (fix.requested) return null;
        }
      }
      await wf.condition(() => fix.requested);
      return null;
    }
    let rested = fixAttempts === 0;
    for (;;) {
      if (rested) {
        const read = await settingsAtUse();
        if (!('settings' in read)) return read.ended;
        const { settings } = read;
        if (settings.status === 'resolved' || settings.status === 'rejected') {
          return end('closed', `Closed while it waited for a fix: the finding file says ${settings.status}.`);
        }
        if (fix.requested) return null;
        const refusal = settings.refusal ? `${input.key} does not go to the fixer: ${settings.refusal}.` : null;
        if (!held) {
          if (settings.autoFix && refusal === null) return null;
          if (refusal !== null || fixAttempts === 0) state.lastFixError = refusal;
          state.waitsForPerson = refusal !== null && settings.kind !== 'defect' && settings.kind !== 'opportunity';
        }
      }
      if (await wf.condition(() => fix.requested, PARKED_REREAD)) return null;
      rested = true;
    }
  };

  const told = new Set<string>();
  let reattempt: { prUrl: string; at: string; note: string } | null = null;

  const tell = async (what: string, body: string): Promise<string | null> => {
    const marker = parkCommentMarker(input.site, input.key, fixAttempts, what);
    if (told.has(marker) || !state.prUrl) return null;
    try {
      await commenting.commentOnFixPr({ prUrl: state.prUrl, marker, body });
      told.add(marker);
      return null;
    } catch (err) {
      if (wf.isCancellation(err)) throw err;
      wf.log.warn('the PR comment was not posted', { key: input.key, what, error: describeError(err) });
      return describeError(err);
    }
  };

  let memoLine: string | undefined;
  let waitLine: string | undefined;
  const syncMemo = (): void => {
    const line = state.step === 'parked' && state.parked ? parkLine(state.parked) : state.waitNote ? waitLine : undefined;
    if (line === memoLine) return;
    memoLine = line;
    wf.upsertMemo({ waitsFor: line });
  };

  const waitExpired = async (wait: 'merge' | 'deploy', note: string): Promise<void> => {
    state.waitNote = `${note} Waiting on since ${nowIso()}.`;
    waitLine = `waiting on the ${wait} past its first bound: ${note}`;
    syncMemo();
    await tell(`${wait}-wait`, waitExpiredComment(wait, note, workflowId));
  };

  const endWaitNote = (): void => {
    state.waitNote = null;
    syncMemo();
  };

  const closeNotice = async (cause: FixNoticeCause): Promise<'closed' | 'failed' | 'left'> => {
    if (!wf.patched(FIX_NOTICE_CLOSE_PATCH)) return 'left';
    try {
      const { closed } = await wf.CancellationScope.nonCancellable(() => closingNotice.closeFixNotice({ site: input.site, key: input.key, cause }));
      state.noticeClose = closed.length > 0 ? `${closed.join(', ')} closed (${cause})` : `no open notice to close (${cause})`;
      return 'closed';
    } catch (err) {
      state.noticeClose = `not closed (${cause}): ${describeError(err)}`;
      wf.log.warn('the notice of the fix park was not closed; the run goes on', { key: input.key, error: state.noticeClose });
      return 'failed';
    }
  };

  const park = async (p: ParkAt): Promise<'resume' | 'fix' | FindingWorkflowResult> => {
    try {
      return await holdPark(p);
    } catch (err) {
      if (p.stage === 'fix' && wf.isCancellation(err) && state.step !== 'done') {
        state.step = 'done';
        await closeNotice('cancelled');
        await wf.CancellationScope.nonCancellable(() => wf.condition(wf.allHandlersFinished));
      }
      throw err;
    }
  };

  const holdPark = async (p: ParkAt): Promise<'resume' | 'fix' | FindingWorkflowResult> => {
    await release(`parked at ${p.stage}`);
    const atFix = p.stage === 'fix';
    const parked: FindingPark = { ...p, since: nowIso(), moves: parkMoves(input.key, p.stage), prUrl: atFix ? null : (state.prUrl ?? null), commentError: null };
    resume.requested = false;
    state.parked = parked;
    state.step = 'parked';
    syncMemo();
    if (p.stage !== 'settings' && !atFix) parked.commentError = await tell(`park-${p.kind}-${p.stage}`, parkComment(parked, workflowId));
    if (atFix && isFixParkKind(p.kind) && p.kind !== 'fix-cancelled') {
      try {
        const notice = await noticing.openFixNotice({
          repo: input.repo,
          site: input.site,
          key: input.key,
          findingPath: input.findingPath,
          kind: p.kind,
          reason: p.reason,
          attemptKey: `${wf.workflowInfo().runId}/${fixAttempts}`,
        });
        parked.noticeUrl = notice.url;
      } catch (err) {
        if (wf.isCancellation(err)) throw err;
        parked.noticeError = describeError(err);
      }
    }
    wf.log.info('parked', { key: input.key, kind: p.kind, stage: p.stage });
    const asked = (): boolean => resume.requested || fix.requested || rejection.verdict !== null;
    for (;;) {
      if (atFix) {
        if (!(await wf.condition(asked, PARKED_REREAD))) {
          const closed = await readAtFixPark(parked);
          if (closed) return closed;
          continue;
        }
      } else {
        await wf.condition(asked);
      }
      if (rejection.verdict) {
        const rejected = await rejectAtPark(rejection.verdict);
        if (rejected) return rejected;
        continue;
      }
      break;
    }
    const moved = fix.requested ? 'fix' : 'resume';
    if (atFix && moved === 'fix') await closeNotice('new-attempt');
    resume.requested = false;
    state.parked = null;
    if (moved === 'fix') state.waitNote = null;
    syncMemo();
    return moved;
  };

  const readAtFixPark = async (parked: FindingPark): Promise<FindingWorkflowResult | null> => {
    let settings: FindingSettings;
    try {
      settings = await parkReading.readFindingSettings({ repo: input.repo, site: input.site, key: input.key, findingPath: input.findingPath });
    } catch (err) {
      if (wf.isCancellation(err)) throw err;
      parked.readError = describeError(err);
      return null;
    }
    parked.readError = null;
    if (resume.requested || fix.requested || rejection.verdict !== null) return null;
    if (settings.status !== 'resolved' && settings.status !== 'rejected') return null;
    state.step = 'done';
    state.parked = null;
    const notice = await closeNotice('decided');
    await wf.condition(wf.allHandlersFinished);
    const fate = { closed: 'is closed', failed: 'could not be closed', left: 'is left as it is' }[notice];
    return end(
      'closed',
      `Closed at its fix park: the finding file says ${settings.status}.` + (parked.noticeUrl ? ` Its notice ${parked.noticeUrl} ${fate}.` : ''),
      { prUrl: null },
    );
  };

  const rejectAtPark = async (verdict: FindingVerdict): Promise<FindingWorkflowResult | null> => {
    const parkedAt = state.parked?.stage ?? null;
    let commitSha: string | null = null;
    try {
      if (verdictSourceWrites(verdict.source)) {
        commitSha = (
          await durable(() =>
            writing.writeFindingVerdict({
              repo: input.repo,
              site: input.site,
              key: input.key,
              findingPath: input.findingPath,
              indexPath: input.indexPath,
              status: verdict.status,
              reason: verdict.reason,
              at: verdict.at,
              source: verdict.source,
            }),
          )
        ).commitSha;
      }
    } catch (err) {
      if (wf.isCancellation(err)) throw err;
      rejection.failed = `The rejection was not written: ${describeError(err)}`;
      rejection.verdict = null;
      return null;
    }
    state.verdict = verdict;
    state.commitSha = commitSha;
    state.parked = null;
    state.waitNote = null;
    if (parkedAt === 'fix') state.step = 'done';
    rejection.done = true;
    rejection.verdict = null;
    if (parkedAt === 'fix') await closeNotice('rejected');
    await wf.condition(wf.allHandlersFinished);
    return end('rejected', rejectedAtParkLine(parkedAt, state.prUrl), { verdict, commitSha, ...(parkedAt === 'fix' ? { prUrl: null } : {}) });
  };

  const settingsAtUse = async (): Promise<{ settings: FindingSettings } | { ended: FindingWorkflowResult | null }> => {
    for (;;) {
      try {
        const settings = await durable(() =>
          settling.readFindingSettings({ repo: input.repo, site: input.site, key: input.key, findingPath: input.findingPath }),
        );
        reviewSetting = settings.review === true;
        return { settings };
      } catch (err) {
        if (!gaveUp(err) || !wf.patched(FAILURE_PARKS_PATCH)) throw err;
        const back = state.step;
        const moved = await park({ kind: 'error', stage: 'settings', reason: fullStop(`The site's settings could not be read: ${describeError(err)}`) });
        if (typeof moved === 'object') return { ended: moved };
        state.step = back;
        if (moved === 'fix') return { ended: null };
      }
    }
  };

  const decidedElsewhere = async (): Promise<FindingWorkflowResult | null> => {
    const read = await settingsAtUse();
    if (!('settings' in read)) return read.ended;
    const { settings } = read;
    if (settings.status !== 'resolved' && settings.status !== 'rejected') return null;
    return end('closed', `Closed after its fix PR ${state.prUrl ?? ''}: the finding file says ${settings.status}.`);
  };

  const slowOrPark = async (
    stage: FindingParkStage,
    err: unknown,
    slow: () => Promise<unknown>,
    what: string,
  ): Promise<'done' | 'resume' | 'fix' | FindingWorkflowResult> => {
    let failure = err;
    if (slowPhaseFor(err)) {
      wf.log.warn('fast retries used up; switching to the slow phase', { key: input.key, stage, interval: SLOW_INTERVAL });
      try {
        await slow();
        return 'done';
      } catch (slowErr) {
        if (wf.isCancellation(slowErr)) throw slowErr;
        failure = slowErr;
      }
    }
    if (failureType(failure) === 'FindingMoved') {
      const closed = await decidedElsewhere();
      if (closed) return closed;
    }
    return await park({ kind: 'error', stage, reason: `${what}: ${describeError(failure)}.` });
  };

  const runFixChild = async (afterPr: string | null, recutCause: RecutCause | null): Promise<FixChildEnding> => {
    if (state.issueUrl) {
      const issueUrl = state.issueUrl;
      try {
        const closed = await closingIssue.closeFixIssue({ site: input.site, key: input.key, issueUrl });
        state.issueClose = closed.closed ? `${issueUrl} closed before the first fix child` : `${issueUrl} left as it is: ${closed.reason}`;
      } catch (err) {
        if (wf.isCancellation(err)) throw err;
        state.issueClose = `${issueUrl} not closed: ${describeError(err)}`;
        wf.log.warn('the old fix issue was not closed; the fix goes on', { key: input.key, error: state.issueClose });
      }
      state.issueUrl = null;
    }
    const childId = fixAttemptWorkflowId(input.site, input.key, `${verifyStamp(nowIso())}-${fixAttempts}`);
    state.fixWorkflowId = childId;
    state.fixResult = null;
    try {
      const result = await wf.executeChild(fixAttemptWorkflow, {
        workflowId: childId,
        taskQueue: QUEUE_FINDINGS,
        parentClosePolicy: wf.ParentClosePolicy.REQUEST_CANCEL,
        cancellationType: wf.ChildWorkflowCancellationType.WAIT_CANCELLATION_COMPLETED,
        args: [
          {
            repo: input.repo,
            site: input.site,
            key: input.key,
            ...(afterPr ? { afterPr } : {}),
            ...(recutCause?.kind === 'red' ? { recutCause } : {}),
          },
        ],
      });
      const ending = fixChildEnding(result);
      state.fixResult = ending.summary;
      return ending;
    } catch (err) {
      if (wf.isCancellation(err)) {
        if (wf.CancellationScope.current().consideredCancelled) throw err;
        state.fixResult = 'cancelled by a person';
        return { kind: 'park', parkKind: 'fix-cancelled', reason: `A person cancelled the fix ${childId}.`, summary: state.fixResult };
      }
      state.fixResult = `failed: ${describeError(err)}`;
      return { kind: 'park', parkKind: 'fix-failed', reason: fullStop(`The fix ${childId} failed: ${describeError(err)}`), summary: state.fixResult };
    }
  };

  try {
    return await fixLoop();
  } finally {
    if (slot.active) await wf.CancellationScope.nonCancellable(() => release('ended'));
  }

  async function fixLoop(): Promise<FindingWorkflowResult> {
    let heldAtVerdict = false;
    if (atUse || wf.patched(VERDICT_MEASURE_PATCH)) {
      const measured = await measureAtVerdict();
      if (measured === 'resolved') {
        const resolved = end('resolved', `Resolved at the verdict: ${state.verdictMeasure}, so no fix was opened.`);
        await wf.condition(wf.allHandlersFinished);
        return resolved;
      }
      if (measured === 'hold') {
        heldAtVerdict = true;
        fix.requested = false;
      }
    }

    let autoFix = false;
    if (!atUse && wf.patched(AUTO_FIX_PATCH)) {
      autoFix = await durable(() => writing.readSiteAutoFix({ repo: input.repo, site: input.site }));
    }

    let lastIssue: { url: string; reason: string } | null = null;
    const takenPrs: string[] = [];
    const askedAgain = (prUrl: string, why: string): void => {
      if (lastIssue) lastIssue.reason = why;
      reattempt = { prUrl, at: nowIso(), note: `${why} A new fix was asked for.` };
    };
    const writeBack = async (prUrl: string, what: string): Promise<'done' | 'fix' | FindingWorkflowResult> => {
      const returned = {
        repo: input.repo,
        site: input.site,
        key: input.key,
        findingPath: input.findingPath,
        indexPath: input.indexPath,
        prUrl,
        at: nowIso(),
      };
      for (;;) {
        state.step = 'waiting-merge';
        try {
          await writing.writeFindingReturned(returned);
          return 'done';
        } catch (err) {
          if (wf.isCancellation(err) || !wf.patched(OPEN_UNTIL_VERIFIED_PATCH)) throw err;
          const settled = await slowOrPark(
            'returned',
            err,
            () => slowWriting.writeFindingReturned({ ...returned, retryAuth: true }),
            `${prUrl} ${what}, and the finding was not written back to approved`,
          );
          if (settled === 'done') return 'done';
          if (settled === 'fix') {
            askedAgain(prUrl, `${prUrl} ${what}, and the finding was not written back to approved.`);
            return 'fix';
          }
          if (settled !== 'resume') return settled;
        }
      }
    };
    let recut = false;
    let recutFrom: string | null = null;
    let recutPrs: string[] = [];
    let recutCauses: Record<string, RecutCause> = {};
    let recutNumber = 0;
    let recutFiles: string[] = [];
    const unanswered: number[] = [];
    let bounds = 0;
    let reopen = false;

    attempts: for (;;) {
      state.step = 'waiting-fix';
      if (state.waitNote) endWaitNote();
      if (reopen && bounds === REOPEN_LIMIT - 1 && (await wf.condition(() => fix.requested, REOPEN_REST))) reopen = false;
      if (!reopen) bounds = 0;
      if (!recut && !reopen && atUse) {
        const closed = await waitAtUse(heldAtVerdict && fixAttempts === 0);
        if (closed) return closed;
      } else if (!recut && !reopen) {
        const parked = input.waitsForPerson === true && fixAttempts === 0;
        if (parked) state.waitsForPerson = true;
        const held = heldAtVerdict && fixAttempts === 0;
        if (parked || held || !(autoFix && fixAttempts === 0)) await wf.condition(() => fix.requested);
      }
      recut = false;
      reopen = false;
      state.waitsForPerson = false;
      state.fixClosedUnmerged = false;
      if (fix.requested || fixAttempts === 0) {
        recutPrs = [];
        recutCauses = {};
      }
      fix.requested = false;
      fixAttempts++;
      state.fixAttempts = fixAttempts;

      const dispatched = wf.patched(FIX_DISPATCH_PATCH);
      state.step = dispatched ? 'waiting-slot' : 'fixing';
      let prUrl!: string;
      let viaIssue = false;
      let child: FixChildEnding | null = null;
      try {
        if (dispatched) {
          await takeSlot(fixAttempts, recutFiles);
          recutFiles = [];
          state.step = 'fixing';
        }
        if (wf.patched(FIX_CHILD_PATCH)) {
          child = await runFixChild(reattempt?.prUrl ?? recutFrom, !reattempt && recutFrom ? (recutCauses[recutFrom] ?? null) : null);
        } else if (wf.patched(ACTION_ADAPTER_PATCH)) {
          viaIssue = true;
          const supersedes = lastIssue;
          const afterPr = reattempt ? { afterPr: reattempt.prUrl } : {};
          if (reattempt && !takenPrs.includes(reattempt.prUrl)) takenPrs.push(reattempt.prUrl);
          const attemptKey = `${wf.workflowInfo().runId}/${fixAttempts}`;
          const issue: FixIssue = await durable(() =>
            writing.openFixIssue({
              repo: input.repo,
              site: input.site,
              key: input.key,
              findingPath: input.findingPath,
              supersedes,
              attemptKey,
              ...afterPr,
            }),
          );
          state.issueUrl = issue.url;
          state.issueAttempt = fixAttempts;
          state.issueCommented = issue.commented === true;
          lastIssue = { url: issue.url, reason: '' };
          const wait = {
            repo: issue.repo,
            issueNumber: issue.number,
            earlierIssueNumbers: unanswered.filter((n) => n !== issue.number),
            excludePrUrls: [...takenPrs],
          };
          let found: string | null;
          try {
            found = (await awaitingPr.awaitFixPr(wait)).prUrl;
          } catch (err) {
            if (!isTimeout(err)) throw err;
            const noPr = `No PR from ${issue.url} within 60 minutes.`;
            if (!unanswered.includes(issue.number)) unanswered.push(issue.number);
            if (!wf.patched(FIXER_REOPEN_PATCH)) throw new Error(noPr);
            found = (await durable(() => looking.findFixPr(wait)))?.prUrl ?? null;
            if (found === null) {
              lastIssue.reason = noPr;
              bounds++;
              reopen = bounds < REOPEN_LIMIT;
              throw new Error(`${noPr} ${reopenLine(bounds)}`);
            }
          }
          prUrl = found;
          takenPrs.push(prUrl);
          state.prUrl = prUrl;
          const pr = prUrl;
          const earlier = reattempt ? { earlier: reattempt } : {};
          await durable(() =>
            writing.writeFindingFix({
              repo: input.repo,
              site: input.site,
              key: input.key,
              findingPath: input.findingPath,
              indexPath: input.indexPath,
              prUrl: pr,
              ...earlier,
            }),
          );
          reattempt = null;
          lastIssue.reason = `${prUrl} closed unmerged`;
        } else {
          const fixed = await wf.executeChild(fixFindingWorkflow, {
            workflowId: fixWorkflowId(input.site, input.key),
            taskQueue: QUEUE_HEAVY,
            args: [
              {
                site: input.site,
                key: input.key,
                repo: input.repo,
                findingPath: input.findingPath,
                indexPath: input.indexPath,
                handoffPath: input.handoffPath,
                branch: input.branch,
                stopAfter: 'pr',
              },
            ],
          });
          prUrl = fixed.prUrl;
        }
      } catch (err) {
        if (wf.isCancellation(err)) throw err;
        state.lastFixError = describeError(err);
        if (lastIssue && !lastIssue.reason) lastIssue.reason = state.lastFixError;
        wf.log.warn('the fix failed; waiting for the next fix signal', { key: input.key, error: state.lastFixError });
        await release('fix failed');
        continue;
      }

      if (child) {
        if (child.kind === 'park') {
          for (;;) {
            const moved = await park({ kind: child.parkKind, stage: 'fix', reason: child.reason });
            if (typeof moved === 'object') return moved;
            if (moved === 'fix') continue attempts;
            wf.log.warn('a resume reached a fix park; parking again', { key: input.key });
          }
        }
        prUrl = child.prUrl;
        await widenSlot(child.files);
        takenPrs.push(prUrl);
        state.prUrl = prUrl;
        const earlier =
          reattempt ??
          (recutFrom
            ? { prUrl: recutFrom, at: nowIso(), note: recutNote(recutFrom, recutCauses[recutFrom] ?? { kind: 'conflict' }, recutNumber, RECUT_LIMIT) }
            : null);
        const record = {
          repo: input.repo,
          site: input.site,
          key: input.key,
          findingPath: input.findingPath,
          indexPath: input.indexPath,
          prUrl,
          ...(earlier ? { earlier } : {}),
        };
        for (;;) {
          state.step = 'fixing';
          try {
            await durable(() => writing.writeFindingFix(record));
            break;
          } catch (err) {
            if (wf.isCancellation(err)) throw err;
            const settled = await slowOrPark('record', err, () => slowFixWriting.writeFindingFix(record), `${prUrl} is open, but its fix record was not written`);
            if (settled === 'done') break;
            if (settled === 'resume' || settled === 'fix') continue;
            return settled;
          }
        }
        reattempt = null;
        recutFrom = null;
        viaIssue = true;
      }
      state.prUrl = prUrl;
      state.lastFixError = null;

      const earlier: PreviewEarlierResult[] = [];
      state.previewTests = 0;
      let tested = null as PreviewOutcome | null;
      const reviewing = reviewSetting && wf.patched(FIX_REVIEW_SEQUENTIAL_PATCH);
      const reviews = { count: 0, sections: new Map<string, FixReviewSection>() };
      const reviewedPr = prUrl;
      const reviewFix = async (outcome: PreviewOutcome): Promise<FixReviewSection> => {
        const sha = outcome.sha;
        const unread = (reason: string): FixReviewSection => ({ sha, text: null, reason, costUsd: null, seconds: null });
        const pr = parsePrUrl(reviewedPr);
        if (sha === null || !pr) return unread("no preview of this PR's head was found");
        const earlierReview = reviews.sections.get(sha);
        if (earlierReview) return earlierReview;
        if (reviews.count >= FIX_REVIEW_LIMIT) return unread(`this attempt has had its ${FIX_REVIEW_LIMIT} reviews`);
        reviews.count++;
        state.step = 'reviewing-fix';
        let section: FixReviewSection;
        try {
          const result = await reviewer.fixReview({
            repo: input.repo,
            site: input.site,
            key: input.key,
            pr: pr.number,
            sha,
            previewOrigin: outcome.origin ?? null,
            ...(input.origin ? { baseOrigin: input.origin } : {}),
          });
          section =
            result.kind === 'superseded'
              ? unread(`superseded: ${result.reason}`)
              : { sha, text: result.text, reason: null, costUsd: result.costUsd, seconds: Math.round(result.totalMs / 1000) };
        } catch (err) {
          if (wf.isCancellation(err)) throw err;
          section = unread(describeError(err));
        }
        reviews.sections.set(sha, section);
        return section;
      };
      const previewTest = viaIssue && wf.patched(PREVIEW_TEST_PATCH);
      let testedSha: string | null = null;
      let entryDone = false;
      const entryAfterTest = async (): Promise<void> => {
        if (!tested || entryDone || !previewPassed(tested) || !wf.patched(FIX_LOG_ENTRY_PATCH)) return;
        const written = await writeFixLogEntry(prUrl, tested.sha);
        entryDone = written.done;
        if (written.testedSha) testedSha = written.testedSha;
      };
      const holdAsDraft = async (): Promise<void> => {
        state.step = 'testing-preview';
        state.fixDraft = null;
        try {
          const held = await prHolding.holdFixPr({ prUrl: reviewedPr, earlier: [...earlier] });
          state.fixDraft = held.state === 'held' ? 'held as a draft until Steward is done' : 'not held: the PR is no longer open';
        } catch (err) {
          if (wf.isCancellation(err)) throw err;
          state.fixDraft = `not held as a draft, so it can merge before its review: ${describeError(err)}`;
          wf.log.warn('the fix PR was not held as a draft; the run goes on', { key: input.key, error: state.fixDraft });
        }
      };
      const markReady = async (outcome: PreviewOutcome): Promise<PreviewDraftAction | 'moved'> => {
        state.step = 'marking-ready';
        const heads = outcome.sha === null ? null : [...new Set([outcome.sha, testedSha ?? outcome.sha])];
        try {
          const settled = await readying.settleReview({ prUrl: reviewedPr, heads });
          if (settled.state === 'moved') return 'moved';
          state.fixDraft =
            settled.draft.kind === 'kept' ? 'left a draft: Steward did not make it one' : settled.draft.kind === 'released' ? 'marked ready' : null;
          return settled.draft;
        } catch (err) {
          if (wf.isCancellation(err)) throw err;
          state.fixDraft = `not marked ready: ${describeError(err)}`;
          wf.log.warn('the fix PR was not marked ready; the merge wait goes on', { key: input.key, error: state.fixDraft });
          return { kind: 'stuck' };
        }
      };
      const readyOnCancel = async (): Promise<void> => {
        await wf.CancellationScope.nonCancellable(async () => {
          try {
            await readyingOnCancel.settleReview({ prUrl: reviewedPr, heads: null });
          } catch (err) {
            wf.log.warn('the run was cancelled and its fix PR may still be a draft', { key: input.key, error: describeError(err) });
          }
        });
      };
      const reviewRound = async (): Promise<'moved' | 'settled'> => {
        let measuredFailure = tested?.failed === true;
        lastPreview = null;
        try {
          await holdAsDraft();
          tested = await testOnPreview(prUrl, earlier, true);
          testedSha = tested.sha;
          measuredFailure = tested.failed;
          const review = await reviewFix(tested);
          await entryAfterTest();
          let draft = lastDraft;
          if (!tested.failed) {
            const marked = await markReady(tested);
            if (marked === 'moved') return 'moved';
            draft = marked;
          }
          try {
            await prHolding.writeFixPrComment({ prUrl: reviewedPr, preview: lastPreview, draft, review });
          } catch (err) {
            if (wf.isCancellation(err)) throw err;
            wf.log.warn('the review was not written to the PR comment', { key: input.key, sha: tested.sha, error: describeError(err) });
          }
          return 'settled';
        } catch (err) {
          const measured = lastPreview as ReportPreviewChecksInput | null;
          const failed = measured?.results ? measured.results.some((row) => !row.pass) : measuredFailure;
          if (wf.isCancellation(err) && !failed) await readyOnCancel();
          throw err;
        }
      };
      const testHead = async (): Promise<void> => {
        if (!reviewing) {
          tested = await testOnPreview(prUrl, earlier);
          testedSha = tested.sha;
          await entryAfterTest();
          return;
        }
        while ((await reviewRound()) === 'moved') {
          if (tested) earlier.push({ sha: tested.sha, line: tested.line });
        }
      };
      if (previewTest) await testHead();

      state.step = 'waiting-merge';
      let merge!: FixPrOutcome;
      let reportConflict = dispatched;
      let skipRed: string | null = null;
      let mergeExpired = false;
      let capped: boolean | null = null;
      mergeWait: for (;;) {
        state.step = 'waiting-merge';
        try {
          for (;;) {
            if (tested?.hasChecks || (reviewing && tested !== null)) {
              retest.prUrl = prUrl;
              retest.testedSha = testedSha;
              retest.requested = false;
              const waited = await mergeOrRetest(
                prUrl,
                {
                  ...(reportConflict ? { reportConflict: true } : {}),
                  ...(testedSha ? { retestAfter: testedSha } : {}),
                  ...(skipRed ? { skipRed } : {}),
                },
                mergeExpired,
              );
              if (waited === 'retest' || waited.state === 'pushed') {
                if (waited === 'retest' && tested.sha) reviews.sections.delete(tested.sha);
                earlier.push({ sha: tested.sha, line: tested.line });
                await testHead();
                state.step = 'waiting-merge';
                continue;
              }
              merge = waited;
            } else {
              const wait = mergeExpired ? mergingOn : merging;
              const options = { ...(reportConflict ? { reportConflict: true } : {}), ...(skipRed ? { skipRed } : {}) };
              merge = Object.keys(options).length > 0 ? await wait.awaitFixPrMerge(prUrl, options) : await wait.awaitFixPrMerge(prUrl);
            }
            if (merge.state !== 'conflicting' && merge.state !== 'red') break;
            const red = merge.state === 'red' ? { sha: merge.headSha ?? '', checks: merge.checks ?? [] } : null;
            skipRed = null;
            if (red && child === null) {
              skipRed = red.sha;
              continue;
            }
            capped ??= child !== null && recutPrs.length >= RECUT_LIMIT && wf.patched(FIX_RECUT_CAP_PATCH);
            const closeMode = child === null ? null : capped ? 'cap' : 'recut';
            let closed;
            try {
              closed = await durable(() =>
                red
                  ? writing.closeConflictingFixPr(prUrl, closeMode ?? undefined, red)
                  : closeMode
                    ? writing.closeConflictingFixPr(prUrl, closeMode)
                    : writing.closeConflictingFixPr(prUrl),
              );
            } catch (err) {
              if (wf.isCancellation(err)) throw err;
              state.lastFixError = `${prUrl} ${red ? recutCauseLine({ kind: 'red', ...red }) : 'conflicts'} and could not be closed: ${describeError(err)}`;
              if (red) skipRed = red.sha;
              else reportConflict = false;
              continue;
            }
            if (!closed.closed) continue;
            const sibling = closed.siblings.length > 0 ? ` with ${closed.siblings.join(', ')}` : '';
            if (lastIssue) {
              lastIssue.reason = red
                ? `${prUrl} ${recutCauseLine({ kind: 'red', ...red })} and was closed; the fix is re-cut from the new master`
                : `${prUrl} conflicted${sibling} and was closed; the fix is re-cut from the new master`;
            }
            break;
          }
          break;
        } catch (err) {
          if (isTimeout(err)) {
            await release('merge timeout');
            if (!wf.patched(OPEN_UNTIL_VERIFIED_PATCH)) {
              return end('merge-timeout', `${prUrl} was not merged or closed within 30 days. The finding is still fixing.`);
            }
            mergeExpired = true;
            await waitExpired('merge', `${prUrl} was not merged or closed within 30 days.`);
            continue;
          }
          if (wf.isCancellation(err) || !wf.patched(OPEN_UNTIL_VERIFIED_PATCH)) throw err;
          const moved = await park({ kind: 'error', stage: 'merge', reason: `The merge wait on ${prUrl} failed: ${describeError(err)}.` });
          if (typeof moved === 'object') return moved;
        }
      }
      endWaitNote();

      if (merge.state === 'conflicting' || merge.state === 'red') {
        const cause: RecutCause =
          merge.state === 'red' ? { kind: 'red', sha: merge.headSha ?? '', checks: merge.checks ?? [] } : { kind: 'conflict' };
        await release(cause.kind);
        if (capped) {
          const written = await writeBack(prUrl, cause.kind === 'red' ? `${recutCauseLine(cause)} and was closed` : 'conflicted and was closed');
          if (written === 'fix') continue attempts;
          if (written !== 'done') return written;
          for (;;) {
            const moved = await park({
              kind: 'fix-recut-cap',
              stage: 'fix',
              reason: recutCapReason([...recutPrs, prUrl], { ...recutCauses, [prUrl]: cause }, RECUT_LIMIT),
            });
            if (typeof moved === 'object') return moved;
            if (moved === 'fix') continue attempts;
            wf.log.warn('a resume reached a fix park; parking again', { key: input.key });
          }
        }
        recut = true;
        if (child) {
          recutFrom = prUrl;
          recutFiles = child.kind === 'pull-request' ? child.files : [];
          recutPrs.push(prUrl);
          recutCauses[prUrl] = cause;
          recutNumber = recutPrs.length;
        }
        continue;
      }

      if (merge.state === 'closed') {
        await release('closed unmerged');
        const written = await writeBack(prUrl, 'closed unmerged');
        if (written === 'fix') continue attempts;
        if (written !== 'done') return written;
        if (child) state.fixClosedUnmerged = true;
        continue;
      }

      const mergeSha = merge.mergeSha as string;
      const pr = parsePrUrl(prUrl);
      if (!pr) throw wf.ApplicationFailure.nonRetryable(`${prUrl} is not a pull request URL.`, 'FindingMalformed');

      let deploy!: ProductionDeploy;
      let deployExpired = false;
      for (;;) {
        state.step = 'waiting-deploy';
        try {
          deploy = await (deployExpired ? deployingOn : deploying).awaitProductionDeploy({
            repo: pr.repo,
            mergeSha,
            environment: PRODUCTION_ENVIRONMENT,
          });
          break;
        } catch (err) {
          if (isTimeout(err)) {
            await release('deploy timeout');
            if (!wf.patched(OPEN_UNTIL_VERIFIED_PATCH)) {
              return end(
                'deploy-timeout',
                `Production did not serve ${mergeSha.slice(0, 7)} within 24 hours. The finding is still fixing.`,
                { mergeSha },
              );
            }
            deployExpired = true;
            await waitExpired('deploy', `Production did not serve ${mergeSha.slice(0, 7)} within 24 hours of the merge.`);
            continue;
          }
          if (wf.isCancellation(err) || !wf.patched(OPEN_UNTIL_VERIFIED_PATCH)) throw err;
          const reason = `The deploy wait for ${mergeSha.slice(0, 7)} failed: ${describeError(err)}.`;
          const moved = await park({ kind: 'error', stage: 'deploy', reason });
          if (typeof moved === 'object') return moved;
          if (moved === 'fix') {
            askedAgain(prUrl, `${prUrl} merged at ${mergeSha.slice(0, 7)}; ${reason}`);
            continue attempts;
          }
        }
      }
      endWaitNote();
      await release('live');

      const previewAtMerge = tested?.failed ? `${tested.line}, at ${tested.sha ? tested.sha.slice(0, 7) : 'no commit'}` : null;
      for (;;) {
        state.step = 'verifying';
        const at = nowIso();
        const verifyId = verifyWorkflowId(input.site, input.key, at);
        const verifyQueue = wf.patched(VERIFIER_HOSTED_PATCH) ? QUEUE_FINDINGS : QUEUE_HEAVY;
        state.verifyWorkflowId = verifyId;
        let parkAs: { kind: FindingParkKind; reason: string };
        try {
          const verified = await wf.executeChild(verifyFindingWorkflow, {
            workflowId: verifyId,
            taskQueue: verifyQueue,
            args: [
              {
                site: input.site,
                key: input.key,
                repo: input.repo,
                findingPath: input.findingPath,
                indexPath: input.indexPath,
                handoffPath: input.handoffPath,
                origin: input.origin,
                at,
                slowRetry: true,
                ...(previewAtMerge ? { previewAtMerge } : {}),
              },
            ],
          });
          const live = { mergeSha, liveSha: deploy.liveSha, verifyWorkflowId: verifyId };
          const answered = verified.outcome === 'resolved' || verified.outcome === 'confirmed' || verified.outcome === 'reopened';
          if (viaIssue && answered && !wf.patched(FIX_LOG_NO_CONFIRM_PATCH) && wf.patched(FIX_LOG_CONFIRM_PATCH)) {
            await confirmFixLogEntry(prUrl);
          }
          if (verified.outcome === 'confirmed') {
            return end(
              'confirmed',
              `Confirmed by its deploy: production serves ${(verified.deploy?.liveSha ?? deploy.liveSha).slice(0, 7)}, which contains ${mergeSha.slice(0, 7)}. No check could measure the fix.`,
              live,
            );
          }
          if (verified.outcome === 'unverifiable') {
            const why = verified.hasBlock === false ? 'has no verify block' : 'has an empty verify block';
            return end(
              'unverifiable',
              `Live at ${deploy.liveSha.slice(0, 7)}, but unverifiable: the finding ${why}, so no check ran. The finding is still fixing.`,
              live,
            );
          }
          if (verified.outcome !== 'reopened' || !wf.patched(OPEN_UNTIL_VERIFIED_PATCH)) {
            return end(verified.outcome, `Verified on production at ${deploy.liveSha.slice(0, 7)}: ${verified.outcome}.`, live);
          }
          parkAs = { kind: 'checks-failed', reason: failedChecksLine(verified.checks, deploy.liveSha) };
        } catch (err) {
          if (wf.isCancellation(err)) throw err;
          if (!wf.patched(OPEN_UNTIL_VERIFIED_PATCH)) {
            return end('verify-failed', `The verify failed: ${describeError(err)}. The finding is still fixing.`, {
              mergeSha,
              liveSha: deploy.liveSha,
              verifyWorkflowId: verifyId,
            });
          }
          const type = failureType(err);
          if (type === 'FindingNotVerifiable' || type === 'FindingMoved') {
            const closed = await decidedElsewhere();
            if (closed) return closed;
          }
          parkAs = {
            kind: type === 'VerifyCheckBroken' || type === 'VerifyBlockInvalid' ? 'checks-broken' : 'error',
            reason: `The verify ${verifyId} failed: ${describeError(err)}.`,
          };
        }
        const moved = await park({ ...parkAs, stage: 'verify' });
        if (typeof moved === 'object') return moved;
        if (moved === 'fix') {
          askedAgain(prUrl, `${prUrl} merged at ${mergeSha.slice(0, 7)}, and ${parkAs.reason}`);
          continue attempts;
        }
      }
    }
  }
}

function failedChecksLine(checks: { n: number; url: string | string[]; kind: string; pass: boolean; expected: string; measured: string }[], liveSha: string): string {
  const failed = checks.filter((check) => !check.pass);
  const rows = failed.map((check) => {
    const url = Array.isArray(check.url) ? check.url.join(', ') : check.url;
    return `check ${check.n} (${check.kind} on ${url}) expected ${check.expected} and measured ${check.measured}`;
  });
  return `Production at ${liveSha.slice(0, 7)} failed ${rows.length > 0 ? rows.join('; ') : 'its checks'}. The finding is reopened.`;
}

export type FixChildEnding =
  | { kind: 'pull-request'; prUrl: string; branch: string | null; files: string[]; summary: string }
  | { kind: 'park'; parkKind: FixParkKind; reason: string; summary: string };

export function fixChildEnding(result: FixAttemptResult): FixChildEnding {
  const { outcome, prUrl, branch, reason, base } = result;
  const on = base?.sha ? ` on ${base.sha.slice(0, 7)}` : '';
  const park = (parkKind: FixParkKind): FixChildEnding => ({
    kind: 'park',
    parkKind,
    reason: fullStop(`The fix ended ${outcome}${on}: ${reason ?? 'no reason given'}`),
    summary: `${outcome}${on}: ${reason ?? 'no reason given'}`,
  });
  switch (outcome) {
    case 'pull-request':
      if (!prUrl) {
        return { kind: 'park', parkKind: 'fix-failed', reason: 'The fix answered pull-request with no pull request.', summary: 'pull-request with no URL' };
      }
      return { kind: 'pull-request', prUrl, branch, files: result.work?.outcome.kind === 'branch' ? result.work.outcome.files : [], summary: `pull-request${on}: ${prUrl}` };
    case 'checks-failed':
      return park('fix-checks-failed');
    case 'refused':
      return park('fix-refused');
    case 'no-change':
      return park('fix-no-change');
    case 'agent-failed':
      return park('fix-agent-failed');
    case 'publish-refused':
      return park('fix-publish-refused');
    case 'base-red':
      return park('fix-base-red');
    default: {
      const unknown: never = outcome;
      throw wf.ApplicationFailure.nonRetryable(`The fix child answered an unknown outcome: ${String(unknown)}.`, 'FixOutcomeUnknown');
    }
  }
}
