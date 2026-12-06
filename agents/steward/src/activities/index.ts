/**
 * Activity registry. One worker process registers both queues (spec §3), so the
 * same module is used for each — the split that matters is which *stub* the
 * workflow calls, not which functions exist where.
 *
 * Phase 1a implemented the light set; Phase 1b adds `vale`, `editorial`, and
 * `patches`; Phase 1c adds `build-audit`; Phase 2 adds `publish` and
 * `verify-deploy`.
 */
export { snapshotDraft, currentContentHash } from './snapshot.js';
export { runCspell } from './cspell.js';
export { runVale } from './vale.js';
export { checkFrontmatter } from './frontmatter.js';
export { editorialPass, eprimeAlternativesPass } from './editorial.js';
export { tellCitations } from './tells.js';
export { applyPatchesActivity } from './patches.js';
export { buildAndAuditDraft } from './build-audit.js';
export { synthesizeReport } from './synthesize.js';
export { archiveReport } from './archive.js';
export { publishPost } from './publish.js';
export { verifyDeploy } from './verify-deploy.js';
export { checkPrChecks } from './publish.js';
// `auditSiteWorkflow`, all on the audit queue: the fast tier is one activity,
// and the deep tier is the fetch pass, one activity per rendered page, and
// assembly (stage 3's fan-out).
export {
  auditSiteFast,
  auditSiteFetchChecks,
  auditRenderedPage,
  assembleDeepAudit,
} from './agent-audit.js';
// Alerting (audit-stack-alerting-and-monitoring card). On the audit queue with
// the workflows that schedule them: both make one HTTP call and touch nothing
// local.
export { reportRunHealth, checkActionUsage } from './health.js';
export {
  resolveAuditUrls,
  resolveRunStamp,
  auditLiveUrl,
  readPublishedScorecard,
  publishScorecardRun,
  readScorecardPrChecks,
  mergeScorecardPr,
  archiveScorecardRun,
} from './scorecard.js';
// The findings gate, on `steward-findings`: GitHub API calls against the
// findings repository and one Temporal visibility list, nothing local.
export {
  readFindingsIndex,
  readFinding,
  writeFindingVerdict,
  writeFindingFix,
  readFixPr,
  readVerifyBlock,
  writeFindingVerification,
  readSiteAutoFix,
  readFindingSettings,
  openFixIssue,
  awaitFixPr,
  findFixPr,
  awaitFixPrMerge,
  awaitProductionDeploy,
  readProductionDeploy,
  awaitPreviewDeploy,
  awaitPrPreview,
  reportPreviewChecks,
  writeFindingReturned,
  listOpenFindingWorkflows,
  // The fix dispatcher (fix-dispatch-by-surface): a slot request and the
  // sweep through the worker's client, and the conflicting PR's close.
  requestFixSlot,
  runningWorkflowIds,
  closeConflictingFixPr,
  commentOnFixPr,
} from './findings.js';
// The fixer, on `steward-heavy`: it needs the checkout, a local Claude Code
// login and git credentials, so it runs on the local worker only.
export { generateHandoff, generateVerifyBlock, readFixChecks, runFixer, reviewFixDiff, openFixerPr } from './fixer.js';
// The verifier's checks, on `steward-heavy` beside the block generator: fetches
// against production and the worker's Chromium.
export { runFindingChecks } from './verify-finding.js';
// The recheck (STW-543), on `steward-findings`: a site's hosts, one block read
// against them, and one commit per changed finding.
export { readSiteHosts, readRecheckBlock, readWatchRun, writeFindingRecheck } from './findings-recheck.js';
// The measurement at an approved verdict (STW-589), on `steward-findings`: one commit.
export { writeFindingVerdictMeasure } from './findings-verdict-measure.js';
// Stage 4: a finding run on a site with no fixer watches production, on its own queue.
export { watchFinding } from './findings-watch.js';
// The look (stage 5), on `steward-findings`: one commit that resolves a finding Argus saw fixed.
export { writeFindingLook } from './findings-look.js';
// The fix log entry (STW-710), on `steward-findings`: the model draft and one commit to the fix PR.
export { draftFixLogEntry, commitFixLogEntry } from './fix-log.js';
export { openFixLogConfirmation, readFixLogConfirmationChecks, mergeFixLogConfirmation } from './fix-log-confirm.js';
// A fix attempt (STW-756): Work on `steward-fix` and Publish on `steward-findings`, hosted only.
export { fixBaseCheck, fixWork, fixPublish } from './fix-attempt.js';
