import * as wf from '@temporalio/workflow';
import type * as activities from '../activities/index.js';
import {
  toolFailurePass,
  type PassKind,
  type PassResult,
  type ReviewReport,
  type ReviewState,
  type ReviewStateResult,
} from '../lib/report.js';
import { selectEprimeFindings } from '../lib/eprime.js';

const QUEUE_LIGHT = 'steward-light';
const QUEUE_HEAVY = 'steward-heavy';

export interface ReviewPostInput {
  slug: string;
  collection?: 'writing' | 'changelog';
  mode?: 'gate' | 'audit';
  skipBuildAudit?: boolean;
  enableAiTells?: boolean;
  enableTellCitations?: boolean;
  enableEprimeAlternatives?: boolean;
}

export const approve = wf.defineSignal<[boolean?, boolean?]>('approve');
export const reject = wf.defineSignal<[string]>('reject');
export const applyPatches = wf.defineSignal<[string[]]>('applyPatches');
export const rereview = wf.defineSignal<[]>('rereview');

export const getReviewState = wf.defineQuery<ReviewStateResult>('getReviewState');

export const PUBLISH_ACTIVITY_OPTIONS = {
  taskQueue: QUEUE_LIGHT,
  startToCloseTimeout: '20 minutes',
  heartbeatTimeout: '1 minute',
  scheduleToCloseTimeout: '24 hours',
  retry: {
    initialInterval: '5 seconds',
    backoffCoefficient: 2,
    maximumInterval: '10 minutes',
    nonRetryableErrorTypes: [
      'ContentHashMismatch',
      'AuthError',
      'NotFound',
      'MalformedPost',
      'PostMissing',
      'UnprocessableRequest',
      'MissingReference',
      'PushRejected',
      'PrePushHookFailed',
    ],
  },
} satisfies wf.ActivityOptions;

const light = {
  snapshot: wf.proxyActivities<Pick<typeof activities, 'snapshotDraft' | 'currentContentHash'>>({
    taskQueue: QUEUE_LIGHT,
    startToCloseTimeout: '30 seconds',
    retry: { maximumAttempts: 3 },
  }),
  frontmatter: wf.proxyActivities<Pick<typeof activities, 'checkFrontmatter'>>({
    taskQueue: QUEUE_LIGHT,
    startToCloseTimeout: '30 seconds',
    retry: { maximumAttempts: 3 },
  }),
  linters: wf.proxyActivities<Pick<typeof activities, 'runCspell' | 'runVale'>>({
    taskQueue: QUEUE_LIGHT,
    startToCloseTimeout: '2 minutes',
    retry: { maximumAttempts: 3 },
  }),
  reporting: wf.proxyActivities<Pick<typeof activities, 'synthesizeReport' | 'archiveReport'>>({
    taskQueue: QUEUE_LIGHT,
    startToCloseTimeout: '2 minutes',
    retry: { maximumAttempts: 3 },
  }),
  editorial: wf.proxyActivities<Pick<typeof activities, 'editorialPass'>>({
    taskQueue: QUEUE_LIGHT,
    startToCloseTimeout: '3 minutes',
    heartbeatTimeout: '30 seconds',
    retry: { maximumAttempts: 3, backoffCoefficient: 2 },
  }),
  tells: wf.proxyActivities<Pick<typeof activities, 'tellCitations'>>({
    taskQueue: QUEUE_LIGHT,
    startToCloseTimeout: '30 seconds',
    retry: { maximumAttempts: 3 },
  }),
  eprime: wf.proxyActivities<Pick<typeof activities, 'eprimeAlternativesPass'>>({
    taskQueue: QUEUE_LIGHT,
    startToCloseTimeout: '3 minutes',
    heartbeatTimeout: '30 seconds',
    retry: { maximumAttempts: 3, backoffCoefficient: 2 },
  }),
  patching: wf.proxyActivities<Pick<typeof activities, 'applyPatchesActivity'>>({
    taskQueue: QUEUE_LIGHT,
    startToCloseTimeout: '1 minute',
    retry: { maximumAttempts: 1 },
  }),
  publishing: wf.proxyActivities<Pick<typeof activities, 'publishPost'>>(PUBLISH_ACTIVITY_OPTIONS),
  verifying: wf.proxyActivities<Pick<typeof activities, 'verifyDeploy' | 'checkPrChecks'>>({
    taskQueue: QUEUE_LIGHT,
    startToCloseTimeout: '2 minutes',
    retry: { maximumAttempts: 1 },
  }),
};

const VERIFY_MAX_ATTEMPTS = 10;
const VERIFY_INTERVAL = '90 seconds';

export const HEAVY_ACTIVITY_OPTIONS = {
  taskQueue: QUEUE_HEAVY,
  startToCloseTimeout: '15 minutes',
  heartbeatTimeout: '30 seconds',
  retry: { maximumAttempts: 2 },
} as const;

const heavy = wf.proxyActivities<Pick<typeof activities, 'buildAndAuditDraft'>>(
  HEAVY_ACTIVITY_OPTIONS,
);

function workflowNow(): string {
  return new Date().toISOString();
}

function describeActivityError(err: unknown): string {
  let current: unknown = err;
  let best = '';
  for (let depth = 0; current instanceof Error && depth < 5; depth++) {
    if (current.message && current.message !== 'Activity task failed') best = current.message;
    current = (current as Error).cause;
  }
  return best || (err instanceof Error ? err.message : String(err));
}

type Decision =
  | { kind: 'approve'; force: boolean; publish: boolean }
  | { kind: 'reject'; reason: string }
  | { kind: 'applyPatches'; ids: string[] }
  | { kind: 'rereview' };

export async function reviewPost(input: ReviewPostInput): Promise<ReviewReport> {
  const collection = input.collection ?? 'writing';
  const mode = input.mode ?? 'gate';

  let state: ReviewState = 'running';
  let report: ReviewReport | undefined;
  let reportPath: string | undefined;
  let staleReason: string | undefined;
  let publishInfo: { branch: string; prUrl: string; title: string } | undefined;

  const pending: Decision[] = [];

  wf.setHandler(getReviewState, (): ReviewStateResult => ({
    state,
    overall: report?.overall,
    summary: report?.summary,
    reportPath,
    staleReason,
    pendingPatches: report?.patches.map((p) => ({ id: p.id, rationale: p.rationale })),
  }));

  wf.setHandler(approve, (force?: boolean, publish?: boolean) => {
    pending.push({ kind: 'approve', force: force === true, publish: publish === true });
  });
  wf.setHandler(reject, (reason: string) => {
    pending.push({ kind: 'reject', reason });
  });
  wf.setHandler(applyPatches, (ids: string[]) => {
    pending.push({ kind: 'applyPatches', ids });
  });
  wf.setHandler(rereview, () => {
    pending.push({ kind: 'rereview' });
  });

  async function runFanOut(): Promise<void> {
    state = 'running';
    staleReason = undefined;

    const snapshot = await light.snapshot.snapshotDraft(input.slug, collection);
    if (mode === 'gate' && snapshot.frontmatter.draft !== true) {
      throw wf.ApplicationFailure.nonRetryable(
        `${snapshot.file} is already published; Steward only reviews drafts in gate mode. ` +
          `To review published content, run an audit instead.`,
        'NotADraft',
      );
    }

    const guard = async (pass: PassKind, run: () => Promise<PassResult>): Promise<PassResult> => {
      try {
        return await run();
      } catch (err) {
        return toolFailurePass(pass, describeActivityError(err), workflowNow());
      }
    };

    const passes = await Promise.all([
      guard('cspell', () => light.linters.runCspell(snapshot.file)),
      guard('vale', () => light.linters.runVale(snapshot.file)),
      guard('frontmatter', () =>
        light.frontmatter.checkFrontmatter(snapshot.file, collection, mode),
      ),
      guard('claims_structure', () =>
        light.editorial.editorialPass(snapshot.file, 'claims-structure'),
      ),
      ...(input.skipBuildAudit
        ? []
        : [guard('build_audit', () => heavy.buildAndAuditDraft(input.slug, collection))]),
      ...(input.enableAiTells
        ? [guard('ai_tells', () => light.editorial.editorialPass(snapshot.file, 'ai-tells'))]
        : []),
      ...(input.enableTellCitations === true
        ? [guard('tell_citations', () => light.tells.tellCitations(snapshot.file))]
        : []),
    ]);

    if (input.enableEprimeAlternatives === true) {
      const eprimeFindings = selectEprimeFindings(passes);
      if (eprimeFindings.length > 0) {
        passes.push(
          await guard('eprime_alternatives', () =>
            light.eprime.eprimeAlternativesPass({ file: snapshot.file, eprimeFindings }),
          ),
        );
      }
    }

    const patchesApplied = report?.human.patchesApplied;

    report = await light.reporting.synthesizeReport({
      snapshot,
      passes,
      mode,
      workflowId: wf.workflowInfo().workflowId,
      runId: wf.workflowInfo().runId,
    });

    if (patchesApplied?.length) {
      report.human = { ...report.human, patchesApplied };
    }

    reportPath = (await light.reporting.archiveReport(report)).reportPath;
    state = 'awaiting_verdict';
  }

  async function runVerification(): Promise<boolean> {
    state = 'verifying_deploy';
    staleReason = undefined;

    for (let attempt = 1; attempt <= VERIFY_MAX_ATTEMPTS; attempt++) {
      const result = await light.verifying.verifyDeploy({
        slug: input.slug,
        collection,
        title: publishInfo!.title,
      });

      report!.publish = {
        ...report!.publish,
        deployVerified: result.deployVerified,
        verification: result.verification,
      };

      if (result.deployVerified) {
        reportPath = (await light.reporting.archiveReport(report!)).reportPath;
        state = 'published';
        return true;
      }

      const checks = await light.verifying.checkPrChecks(publishInfo!.branch);
      if (checks.state === 'failing') {
        state = 'publishing';
        staleReason =
          `PR CI is FAILING — merge is blocked, so waiting cannot succeed. ` +
          `Failing: ${checks.failing.join(', ')}. ` +
          `PR: ${publishInfo!.prUrl}. ` +
          `Fix the cause, then send \`approve\` again to resume verification. ` +
          `(Stopped after attempt ${attempt} of ${VERIFY_MAX_ATTEMPTS} rather than polling production for nothing.)`;
        reportPath = (await light.reporting.archiveReport(report!)).reportPath;
        return false;
      }

      if (attempt < VERIFY_MAX_ATTEMPTS) await wf.sleep(VERIFY_INTERVAL);
    }

    const failed = report!.publish.verification?.filter((v) => !v.ok).map((v) => v.check) ?? [];
    state = 'publishing';
    staleReason =
      `PR open, awaiting merge: ${publishInfo!.prUrl}. ` +
      `Verification against production did not pass after ${VERIFY_MAX_ATTEMPTS} attempts ` +
      `(still failing: ${failed.join(', ') || 'none recorded'}). ` +
      `This is the expected state until the PR is merged — Steward never merges. ` +
      `Merge it, then send \`approve\` again to resume verification.`;
    reportPath = (await light.reporting.archiveReport(report!)).reportPath;
    return false;
  }

  await runFanOut();

  if (mode === 'audit') {
    state = 'audited';
    return report!;
  }

  for (;;) {
    await wf.condition(() => pending.length > 0);
    const decision = pending.shift()!;

    if (decision.kind === 'rereview') {
      await runFanOut();
      continue;
    }

    if (decision.kind === 'applyPatches') {
      state = 'applying_patches';
      staleReason = undefined;
      try {
        const applied = await light.patching.applyPatchesActivity({
          report: report!,
          patchIds: decision.ids,
        });

        report!.human = { ...report!.human, patchesApplied: applied.applied };

        state = 'stale';
        staleReason = `Applied ${applied.applied.join(', ')} to ${applied.file}. The file has changed, so this review is stale — send \`rereview\` to re-run the checks against the new bytes.`;
      } catch (err) {
        state = 'awaiting_verdict';
        staleReason = `Patch application failed and nothing was written: ${describeActivityError(err)}`;
      }
      continue;
    }

    if (decision.kind === 'reject') {
      report!.human = {
        ...report!.human,
        decision: 'rejected',
        reason: decision.reason,
        decidedAt: workflowNow(),
      };
      reportPath = (await light.reporting.archiveReport(report!)).reportPath;
      state = 'rejected';
      return report!;
    }

    if (publishInfo) {
      if (await runVerification()) return report!;
      continue;
    }

    if (report!.overall === 'block' && !decision.force) {
      staleReason =
        'Approve refused: the report has blocking findings. Fix them and send `rereview`, or approve with --force.';
      continue;
    }

    const currentHash = await light.snapshot.currentContentHash(input.slug, collection);
    if (currentHash !== report!.contentSha256) {
      state = 'stale';
      staleReason =
        currentHash === null
          ? 'Approve refused: the post file no longer exists.'
          : `Approve refused: the file changed since it was reviewed (reviewed ${report!.contentSha256.slice(0, 12)}, on disk ${currentHash.slice(0, 12)}). Send \`rereview\`.`;
      continue;
    }

    report!.human = {
      ...report!.human,
      decision: decision.force ? 'approved_force' : 'approved',
      decidedAt: workflowNow(),
    };
    staleReason = undefined;

    if (!decision.publish) {
      reportPath = (await light.reporting.archiveReport(report!)).reportPath;
      state = 'approved';
      return report!;
    }

    state = 'publishing';
    let published: { branch: string; prUrl: string; title: string };
    try {
      published = await light.publishing.publishPost({ report: report! });
    } catch (err) {
      state = 'awaiting_verdict';
      staleReason =
        `Publish failed and no PR was opened: ${describeActivityError(err)}. ` +
        `The review is intact and still approved-pending — fix the cause ` +
        `(credentials and remote are the usual ones) and send \`approve\` again.`;
      reportPath = (await light.reporting.archiveReport(report!)).reportPath;
      continue;
    }
    publishInfo = published;
    report!.publish = {
      ...report!.publish,
      branch: published.branch,
      prUrl: published.prUrl,
    };
    reportPath = (await light.reporting.archiveReport(report!)).reportPath;

    if (await runVerification()) return report!;
    continue;
  }
}
