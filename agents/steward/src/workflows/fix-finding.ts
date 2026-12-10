import * as wf from '@temporalio/workflow';
import type * as activities from '../activities/index.js';
import { defectFixRefusal, parseFindingBody, parsePrUrl } from '../lib/findings.js';
import type { FixerDiffReview } from '../lib/diff-review.js';
import type { FixerSiteChecks } from '../lib/fixer.js';
import type { VerifyCheck, VerifyCheckResult } from '../lib/verify-checks.js';
import { QUEUE_HEAVY } from '../lib/task-queues.js';

export const PREVIEW_VERIFY_PATCH = 'fixer-preview-verify';

export const DIFF_REVIEW_PATCH = 'fixer-diff-review';

const PREVIEW_ENVIRONMENT = 'Preview';

export type FixFindingStopAfter = 'pr';

export interface FixFindingInput {
  site: string;
  key: string;
  repo: string;
  findingPath: string;
  indexPath: string;
  handoffPath: string;
  branch: string;
  stopAfter: FixFindingStopAfter;
}

export interface FixFindingResult {
  site: string;
  key: string;
  prUrl: string;
  draft: boolean;
  branch: string;
  commitSha: string;
  filesChanged: string[];
  handoffCommitSha: string | null;
  findingCommitSha: string | null;
  run: {
    exitCode: number;
    timedOut: boolean;
    model: string | null;
    numTurns: number | null;
    costUsd: number | null;
    handoffCostUsd: number | null;
    permissionDenials: string[];
    timingsMs: { worktree: number; install: number; claude: number; checks: number; push: number; total: number };
    checks: { n: number; status: 'pass' | 'fail' | 'not-run'; command: string | null }[];
  };
  verify?: FixerSiteChecks & { previewOrigin: string | null };
  review?: FixerDiffReview;
}

export type FixFindingStep =
  | 'reading'
  | 'generating'
  | 'testing-production'
  | 'fixing'
  | 'reviewing'
  | 'opening'
  | 'writing'
  | 'waiting-preview'
  | 'testing-preview'
  | 'done';

export interface FixFindingState {
  site: string;
  key: string;
  step: FixFindingStep;
  prUrl: string | null;
}

export const fixFindingStateQuery = wf.defineQuery<FixFindingState>('state');

const GITHUB_PERMANENT = ['AuthError', 'NotFound', 'UnprocessableRequest'];

const reading = wf.proxyActivities<Pick<typeof activities, 'readFinding'>>({
  taskQueue: QUEUE_HEAVY,
  startToCloseTimeout: '1 minute',
  retry: { maximumAttempts: 3, nonRetryableErrorTypes: [...GITHUB_PERMANENT, 'FindingMissing'] },
});

const generating = wf.proxyActivities<Pick<typeof activities, 'generateHandoff'>>({
  taskQueue: QUEUE_HEAVY,
  startToCloseTimeout: '15 minutes',
  heartbeatTimeout: '30 seconds',
  retry: { maximumAttempts: 2, nonRetryableErrorTypes: GITHUB_PERMANENT },
});

const regenerating = wf.proxyActivities<Pick<typeof activities, 'generateVerifyBlock'>>({
  taskQueue: QUEUE_HEAVY,
  startToCloseTimeout: '15 minutes',
  heartbeatTimeout: '30 seconds',
  retry: { maximumAttempts: 2, nonRetryableErrorTypes: [...GITHUB_PERMANENT, 'HandoffMissing', 'FixerBusy'] },
});

const choosing = wf.proxyActivities<Pick<typeof activities, 'readFixChecks'>>({
  taskQueue: QUEUE_HEAVY,
  startToCloseTimeout: '1 minute',
  retry: { maximumAttempts: 3, nonRetryableErrorTypes: ['VerifyBlockInvalid'] },
});

const checking = wf.proxyActivities<Pick<typeof activities, 'runFindingChecks'>>({
  taskQueue: QUEUE_HEAVY,
  startToCloseTimeout: '5 minutes',
  retry: {
    maximumAttempts: 3,
    initialInterval: '15 seconds',
    backoffCoefficient: 4,
    nonRetryableErrorTypes: ['VerifyCheckBroken', 'PreviewBypassMissing'],
  },
});

const fixing = wf.proxyActivities<Pick<typeof activities, 'runFixer'>>({
  taskQueue: QUEUE_HEAVY,
  startToCloseTimeout: '75 minutes',
  heartbeatTimeout: '30 seconds',
  retry: { maximumAttempts: 1 },
  cancellationType: wf.ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
});

const reviewing = wf.proxyActivities<Pick<typeof activities, 'reviewFixDiff'>>({
  taskQueue: QUEUE_HEAVY,
  startToCloseTimeout: '10 minutes',
  heartbeatTimeout: '30 seconds',
  retry: { maximumAttempts: 1 },
});

const opening = wf.proxyActivities<Pick<typeof activities, 'openFixerPr'>>({
  taskQueue: QUEUE_HEAVY,
  startToCloseTimeout: '1 minute',
  retry: { maximumAttempts: 5, initialInterval: '2 seconds', nonRetryableErrorTypes: GITHUB_PERMANENT },
});

const writing = wf.proxyActivities<Pick<typeof activities, 'writeFindingFix'>>({
  taskQueue: QUEUE_HEAVY,
  startToCloseTimeout: '1 minute',
  retry: {
    maximumAttempts: 5,
    initialInterval: '2 seconds',
    backoffCoefficient: 2,
    nonRetryableErrorTypes: [...GITHUB_PERMANENT, 'FindingMissing', 'FindingMalformed', 'FindingMoved'],
  },
});

const previewing = wf.proxyActivities<Pick<typeof activities, 'awaitPreviewDeploy'>>({
  taskQueue: QUEUE_HEAVY,
  startToCloseTimeout: '1 minute',
  scheduleToCloseTimeout: '20 minutes',
  retry: {
    initialInterval: '30 seconds',
    backoffCoefficient: 1,
    nonRetryableErrorTypes: [...GITHUB_PERMANENT, 'PreviewFailed'],
  },
});

function isTimeout(err: unknown): boolean {
  return err instanceof wf.ActivityFailure && (err.retryState === 'TIMEOUT' || err.cause instanceof wf.TimeoutFailure);
}

function failedAs(err: unknown, type: string): boolean {
  return err instanceof wf.ActivityFailure && err.cause instanceof wf.ApplicationFailure && err.cause.type === type;
}

function describeError(err: unknown): string {
  let current: unknown = err;
  let best = '';
  for (let depth = 0; current instanceof Error && depth < 6; depth++) {
    if (current.message && current.message !== 'Activity task failed') best = current.message;
    current = (current as Error).cause;
  }
  return best || (err instanceof Error ? err.message : String(err));
}

interface Measured {
  results: VerifyCheckResult[] | null;
  broken: string | null;
}

async function measure(key: string, checks: VerifyCheck[], previewOrigin?: string): Promise<Measured> {
  try {
    const run = await checking.runFindingChecks({ key, checks, ...(previewOrigin ? { previewOrigin } : {}) });
    return { results: run.results, broken: null };
  } catch (err) {
    if (failedAs(err, 'VerifyCheckBroken')) return { results: null, broken: describeError(err) };
    throw err;
  }
}

function showsTheDefect(measured: Measured): boolean {
  return measured.broken === null && (measured.results ?? []).every((row) => !row.pass);
}

async function testOnProduction(
  input: FixFindingInput,
  findingText: string,
  handoff: string,
): Promise<{ handoff: string; site: FixerSiteChecks }> {
  const chosen = await choosing.readFixChecks({
    key: input.key,
    findingPath: input.findingPath,
    findingText,
    handoff,
  });
  const site: FixerSiteChecks = {
    source: chosen.source,
    regenerated: false,
    regenerateError: null,
    block: chosen.checks,
    coverage: chosen.coverage ?? null,
    production: null,
    productionNote: null,
    preview: null,
    previewNote: null,
  };
  if (site.block.length === 0) return { handoff, site };

  let measured = await measure(input.key, site.block);
  if (chosen.source === 'handoff' && !showsTheDefect(measured)) {
    try {
      const again = await regenerating.generateVerifyBlock({
        repo: input.repo,
        key: input.key,
        findingText,
        handoffPath: input.handoffPath,
        origin: chosen.origin,
        rejected: { checks: site.block, results: measured.results, broken: measured.broken },
      });
      handoff = again.handoff ?? handoff;
      site.block = again.checks;
      site.coverage = again.coverage ?? null;
      site.regenerated = true;
      if (site.block.length === 0) return { handoff, site };
      measured = await measure(input.key, site.block);
    } catch (err) {
      if (wf.isCancellation(err)) throw err;
      site.regenerateError = describeError(err);
    }
  }
  site.production = measured.results;
  site.productionNote = measured.broken;
  return { handoff, site };
}

async function testOnPreview(
  input: FixFindingInput,
  state: FixFindingState,
  site: FixerSiteChecks,
  prUrl: string,
  headSha: string,
): Promise<string | null> {
  const pr = parsePrUrl(prUrl);
  if (!pr) {
    site.previewNote = `${prUrl} is not a pull request URL, so its preview could not be found.`;
    return null;
  }
  state.step = 'waiting-preview';
  let origin: string;
  try {
    origin = (await previewing.awaitPreviewDeploy({ repo: pr.repo, sha: headSha, environment: PREVIEW_ENVIRONMENT })).origin;
  } catch (err) {
    if (wf.isCancellation(err)) throw err;
    site.previewNote = isTimeout(err)
      ? `No ${PREVIEW_ENVIRONMENT} deployment of ${headSha.slice(0, 7)} was ready within 20 minutes.`
      : describeError(err);
    return null;
  }

  state.step = 'testing-preview';
  try {
    const measured = await measure(input.key, site.block, origin);
    site.preview = measured.results;
    site.previewNote = measured.broken;
  } catch (err) {
    if (wf.isCancellation(err)) throw err;
    site.previewNote = describeError(err);
  }
  return origin;
}

export async function fixFindingWorkflow(input: FixFindingInput): Promise<FixFindingResult> {
  if (input.stopAfter !== 'pr') {
    throw wf.ApplicationFailure.nonRetryable(
      `stopAfter "${String(input.stopAfter)}" is not a stop point this workflow knows.`,
      'UnknownStopPoint',
    );
  }

  const state: FixFindingState = { site: input.site, key: input.key, step: 'reading', prUrl: null };
  wf.setHandler(fixFindingStateQuery, () => state);

  const finding = await reading.readFinding(input.repo, input.findingPath);
  const refusal = defectFixRefusal(finding.data, parseFindingBody(finding.text));
  if (refusal) {
    throw wf.ApplicationFailure.nonRetryable(
      `${input.key} does not go to the fixer: ${refusal}.`,
      'FindingNotFixable',
    );
  }

  state.step = 'generating';
  const generated = await generating.generateHandoff({
    repo: input.repo,
    key: input.key,
    findingText: finding.text,
    handoffPath: input.handoffPath,
  });

  let handoff = generated.handoff;
  let site: FixerSiteChecks | null = null;
  if (wf.patched(PREVIEW_VERIFY_PATCH)) {
    state.step = 'testing-production';
    ({ handoff, site } = await testOnProduction(input, finding.text, handoff));
  }

  state.step = 'fixing';
  const run = await fixing.runFixer({
    key: input.key,
    handoff,
    branch: input.branch,
    baseSha: generated.baseSha,
  });

  let review: FixerDiffReview | null = null;
  if (wf.patched(DIFF_REVIEW_PATCH)) {
    state.step = 'reviewing';
    try {
      const reviewed = await reviewing.reviewFixDiff({
        key: input.key,
        findingText: finding.text,
        handoff,
        baseSha: generated.baseSha,
        headSha: run.commitSha,
        coverage: site?.coverage ?? null,
      });
      review = { problems: reviewed.problems, incomplete: reviewed.incomplete };
    } catch (err) {
      if (wf.isCancellation(err)) throw err;
      review = { problems: [], incomplete: `The review activity failed: ${describeError(err)}` };
    }
  }

  state.step = 'opening';
  const prInput = {
    key: input.key,
    findingText: finding.text,
    handoff,
    branch: run.branch,
    base: run.base,
    filesChanged: run.filesChanged,
    checks: run.checks,
    exitCode: run.claude.exitCode,
    timedOut: run.claude.timedOut,
    ...(review ? { review } : {}),
  };
  const pr = await opening.openFixerPr(site ? { ...prInput, site } : prInput);
  state.prUrl = pr.prUrl;

  state.step = 'writing';
  const written = await writing.writeFindingFix({
    repo: input.repo,
    site: input.site,
    key: input.key,
    findingPath: input.findingPath,
    indexPath: input.indexPath,
    prUrl: pr.prUrl,
  });

  let draft = pr.draft;
  let previewOrigin: string | null = null;
  if (site && site.block.length > 0) {
    previewOrigin = await testOnPreview(input, state, site, pr.prUrl, run.commitSha);
    try {
      draft = (await opening.openFixerPr({ ...prInput, site })).draft;
    } catch (err) {
      if (wf.isCancellation(err)) throw err;
      wf.log.warn('the PR was not updated with the preview test', { key: input.key, error: describeError(err) });
    }
  }

  state.step = 'done';
  return {
    site: input.site,
    key: input.key,
    prUrl: pr.prUrl,
    draft,
    branch: run.branch,
    commitSha: run.commitSha,
    filesChanged: run.filesChanged,
    handoffCommitSha: generated.commitSha,
    findingCommitSha: written.commitSha,
    run: {
      exitCode: run.claude.exitCode,
      timedOut: run.claude.timedOut,
      model: run.claude.model,
      numTurns: run.claude.numTurns,
      costUsd: run.claude.costUsd,
      handoffCostUsd: generated.claude.costUsd,
      permissionDenials: run.claude.permissionDenials,
      timingsMs: run.timingsMs,
      checks: run.checks,
    },
    ...(site ? { verify: { ...site, previewOrigin } } : {}),
    ...(review ? { review } : {}),
  };
}
