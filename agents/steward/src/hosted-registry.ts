import type { Duration } from '@temporalio/common';
import {
  assembleDeepAudit,
  auditRenderedPage,
  auditSiteFast,
  auditSiteFetchChecks,
} from './activities/agent-audit.js';
import { checkActionUsage, reportRunHealth } from './activities/health.js';
import {
  awaitFixPr,
  findFixPr,
  awaitFixPrMerge,
  awaitPrPreview,
  awaitProductionDeploy,
  closeConflictingFixPr,
  commentOnFixPr,
  readProductionDeploy,
  listOpenFindingWorkflows,
  openFixIssue,
  closeFixIssue,
  closeFixNotice,
  openFixNotice,
  readFinding,
  readFindingsIndex,
  readFixPr,
  readSiteAutoFix,
  readFindingSettings,
  holdFixPr,
  settleReview,
  writeFixPrComment,
  readVerifyBlock,
  reportPreviewChecks,
  requestFixSlot,
  runningWorkflowIds,
  writeFindingFix,
  writeFindingReturned,
  writeFindingVerdict,
  writeFindingVerification,
} from './activities/findings.js';
import { runFindingChecks } from './activities/verify-finding.js';
import { fixBaseCheck, fixPublish, fixWork } from './activities/fix-attempt.js';
import { fixReview } from './activities/fix-review.js';
import { readRecheckBlock, readSiteHosts, readWatchRun, writeFindingRecheck } from './activities/findings-recheck.js';
import { writeFindingVerdictMeasure } from './activities/findings-verdict-measure.js';
import { watchFinding } from './activities/findings-watch.js';
import { writeFindingLook } from './activities/findings-look.js';
import { readConsultantTask, runPublicFastAudit, sendConsultantQuestion } from './activities/public-check.js';
import { commitFixLogEntry, draftFixLogEntry } from './activities/fix-log.js';
import { mergeFixLogConfirmation, openFixLogConfirmation, readFixLogConfirmationChecks } from './activities/fix-log-confirm.js';
import {
  archiveScorecardRun,
  auditLiveUrl,
  mergeScorecardPr,
  publishScorecardRun,
  readPublishedScorecard,
  readScorecardPrChecks,
  resolveAuditUrls,
  resolveRunStamp,
} from './activities/scorecard.js';
import {
  HOSTED_ACTIVITY_CONCURRENCY,
  HOSTED_FAST_ACTIVITY_CONCURRENCY,
  HOSTED_FINDINGS_ACTIVITY_CONCURRENCY,
  HOSTED_FINDINGS_CHECKS_ACTIVITY_CONCURRENCY,
  HOSTED_FINDINGS_WATCH_ACTIVITY_CONCURRENCY,
  HOSTED_FIX_ACTIVITY_CONCURRENCY,
  QUEUE_AUDIT,
  QUEUE_AUDIT_FAST,
  QUEUE_FINDINGS,
  QUEUE_FINDINGS_CHECKS,
  QUEUE_FINDINGS_WATCH,
  QUEUE_FIX,
} from './config.js';

export interface HostedQueue {
  readonly taskQueue: string;
  readonly activities: Record<string, (...args: never[]) => unknown>;
  readonly carriesWorkflows: boolean;
  readonly maxConcurrentActivityTaskExecutions: number;
  readonly maxHeartbeatThrottleInterval?: Duration;
}

export const publicAuditActivities = {
  auditSiteFast,
  auditSiteFetchChecks,
  auditRenderedPage,
  assembleDeepAudit,
};

export const auditActivities = {
  ...publicAuditActivities,
  resolveAuditUrls,
  resolveRunStamp,
  auditLiveUrl,
  readPublishedScorecard,
  publishScorecardRun,
  readScorecardPrChecks,
  mergeScorecardPr,
  archiveScorecardRun,
  reportRunHealth,
  checkActionUsage,
};

const fastActivities = { auditSiteFast };

export const findingsActivities = {
  readFindingsIndex,
  readFinding,
  writeFindingVerdict,
  writeFindingReturned,
  readSiteAutoFix,
  readFindingSettings,
  openFixIssue,
  openFixNotice,
  closeFixIssue,
  closeFixNotice,
  awaitFixPr,
  findFixPr,
  writeFindingFix,
  awaitFixPrMerge,
  awaitPrPreview,
  awaitProductionDeploy,
  readProductionDeploy,
  listOpenFindingWorkflows,
  readFixPr,
  readVerifyBlock,
  runFindingChecks,
  writeFindingVerification,
  reportPreviewChecks,
  requestFixSlot,
  runningWorkflowIds,
  closeConflictingFixPr,
  commentOnFixPr,
  reportRunHealth,
  readSiteHosts,
  readRecheckBlock,
  writeFindingRecheck,
  readWatchRun,
  writeFindingVerdictMeasure,
  writeFindingLook,
  draftFixLogEntry,
  commitFixLogEntry,
  openFixLogConfirmation,
  readFixLogConfirmationChecks,
  mergeFixLogConfirmation,
  fixPublish,
  fixBaseCheck,
  holdFixPr,
  settleReview,
  writeFixPrComment,
  sendConsultantQuestion,
  readConsultantTask,
  runPublicFastAudit,
};

export const watchActivities = { watchFinding };

export const checksActivities = { runFindingChecks };

export const fixActivities = { fixWork, fixReview };

export function hostedRegistry(): readonly [HostedQueue, HostedQueue, HostedQueue, HostedQueue, HostedQueue, HostedQueue] {
  return [
    {
      taskQueue: QUEUE_AUDIT,
      activities: auditActivities,
      carriesWorkflows: true,
      maxConcurrentActivityTaskExecutions: HOSTED_ACTIVITY_CONCURRENCY,
    },
    {
      taskQueue: QUEUE_AUDIT_FAST,
      activities: fastActivities,
      carriesWorkflows: false,
      maxConcurrentActivityTaskExecutions: HOSTED_FAST_ACTIVITY_CONCURRENCY,
    },
    {
      taskQueue: QUEUE_FINDINGS,
      activities: findingsActivities,
      carriesWorkflows: true,
      maxConcurrentActivityTaskExecutions: HOSTED_FINDINGS_ACTIVITY_CONCURRENCY,
    },
    {
      taskQueue: QUEUE_FINDINGS_WATCH,
      activities: watchActivities,
      carriesWorkflows: false,
      maxConcurrentActivityTaskExecutions: HOSTED_FINDINGS_WATCH_ACTIVITY_CONCURRENCY,
    },
    {
      taskQueue: QUEUE_FINDINGS_CHECKS,
      activities: checksActivities,
      carriesWorkflows: false,
      maxConcurrentActivityTaskExecutions: HOSTED_FINDINGS_CHECKS_ACTIVITY_CONCURRENCY,
    },
    {
      taskQueue: QUEUE_FIX,
      activities: fixActivities,
      carriesWorkflows: false,
      maxConcurrentActivityTaskExecutions: HOSTED_FIX_ACTIVITY_CONCURRENCY,
      maxHeartbeatThrottleInterval: '10 seconds',
    },
  ];
}

export function publicRegistry(): readonly [HostedQueue, HostedQueue] {
  return [
    {
      taskQueue: QUEUE_AUDIT,
      activities: publicAuditActivities,
      carriesWorkflows: true,
      maxConcurrentActivityTaskExecutions: HOSTED_ACTIVITY_CONCURRENCY,
    },
    {
      taskQueue: QUEUE_AUDIT_FAST,
      activities: fastActivities,
      carriesWorkflows: false,
      maxConcurrentActivityTaskExecutions: HOSTED_FAST_ACTIVITY_CONCURRENCY,
    },
  ];
}
