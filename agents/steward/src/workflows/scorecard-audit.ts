import * as wf from '@temporalio/workflow';
import type { auditActivities } from '../hosted-registry.js';
import {
  aggregate,
  carrySkippedScores,
  checkAuditSet,
  decidePublish,
  lighthousePassed,
  PERFORMANCE_PASS_THRESHOLD,
  performanceFromSamples,
  lighthouseVersionCounts,
  pageCheckResults,
  summariseAxeTool,
  summariseLighthouseTool,
  summariseReadingBudget,
  type AuditPlan,
  type PageAuditOutcome,
  type PageCheckResult,
  type PublishDecision,
  type ScorecardRunRecord,
} from '../lib/scorecard-aggregate.js';
import type { ReadingBudget } from '../lib/agent-audit/reading-budget.js';
import { scorecardRunShape, type RunShape, type ScorecardMergeShape, type ScorecardShapeInput } from '../lib/run-health.js';
import { QUEUE_AUDIT } from '../lib/task-queues.js';

export const RUN_SHAPE_RECOVERY_PATCH = 'scorecard-run-shape-recovery';

export const MIXED_LIGHTHOUSE_PATCH = 'scorecard-mixed-lighthouse-refusal';

export const PERFORMANCE_RECHECK_PATCH = 'scorecard-performance-recheck';

export const SCORECARD_AUTO_MERGE_PATCH = 'scorecard-auto-merge';

export const NIGHTLY_PUBLISH_PATCH = 'scorecard-nightly-publish';

export const HOLD_UNHEALTHY_PATCH = 'scorecard-hold-unhealthy';

export const ARCHIVE_IN_PR_PATCH = 'scorecard-archive-in-pr';

export const MERGE_POLL_LIMIT = 30;
export const MERGE_POLL_INTERVAL = '60 seconds';

export interface ScorecardAuditInput {
  urls?: string[];
  sitemapUrl: string;
  publishMode: 'pr' | 'dry-run';
  maxAgeDays: number;
  triggeredBy: 'schedule' | 'manual';
  timeZone: string;
  date?: string;
  allowShrink?: boolean;
  note?: string;
}

export interface ScorecardAuditResult {
  decision: 'open-pr' | 'no-op';
  reason: string;
  prUrl?: string;
  mergeSha?: string;
  mergeRefusal?: string;
  record: ScorecardRunRecord;
  perPage: Array<{
    url: string;
    scores: Record<string, number>;
    axeViolations: number;
    readingBudget?: ReadingBudget;
    performanceSamples?: number[];
    agenticChecks?: PageCheckResult[];
  }>;
}

const DURABLE = {
  scheduleToCloseTimeout: '6 hours',
  retry: { initialInterval: '2 seconds', backoffCoefficient: 2, maximumInterval: '15 minutes' },
} as const;

const light = {
  resolving: wf.proxyActivities<Pick<typeof auditActivities, 'resolveAuditUrls' | 'resolveRunStamp'>>({
    taskQueue: QUEUE_AUDIT,
    startToCloseTimeout: '1 minute',
    ...DURABLE,
  }),
  reading: wf.proxyActivities<Pick<typeof auditActivities, 'readPublishedScorecard'>>({
    taskQueue: QUEUE_AUDIT,
    startToCloseTimeout: '2 minutes',
    ...DURABLE,
  }),
  publishing: wf.proxyActivities<Pick<typeof auditActivities, 'publishScorecardRun'>>({
    taskQueue: QUEUE_AUDIT,
    startToCloseTimeout: '2 minutes',
    retry: {
      maximumAttempts: 1,
      nonRetryableErrorTypes: ['AuthError', 'NotFound', 'UnprocessableRequest'],
    },
  }),
  archiving: wf.proxyActivities<Pick<typeof auditActivities, 'archiveScorecardRun'>>({
    taskQueue: QUEUE_AUDIT,
    startToCloseTimeout: '2 minutes',
    scheduleToCloseTimeout: DURABLE.scheduleToCloseTimeout,
    retry: { ...DURABLE.retry, nonRetryableErrorTypes: ['AuthError', 'NotFound', 'UnprocessableRequest'] },
  }),
  checking: wf.proxyActivities<Pick<typeof auditActivities, 'readScorecardPrChecks'>>({
    taskQueue: QUEUE_AUDIT,
    startToCloseTimeout: '1 minute',
    ...DURABLE,
  }),
  merging: wf.proxyActivities<Pick<typeof auditActivities, 'mergeScorecardPr'>>({
    taskQueue: QUEUE_AUDIT,
    startToCloseTimeout: '2 minutes',
    scheduleToCloseTimeout: DURABLE.scheduleToCloseTimeout,
    retry: { ...DURABLE.retry, nonRetryableErrorTypes: ['AuthError', 'NotFound', 'UnprocessableRequest'] },
  }),
  alerting: wf.proxyActivities<Pick<typeof auditActivities, 'reportRunHealth' | 'checkActionUsage'>>({
    taskQueue: QUEUE_AUDIT,
    startToCloseTimeout: '1 minute',
    retry: { maximumAttempts: 1 },
  }),
};

const heavy = wf.proxyActivities<Pick<typeof auditActivities, 'auditLiveUrl'>>({
  taskQueue: QUEUE_AUDIT,
  startToCloseTimeout: '5 minutes',
  heartbeatTimeout: '30 seconds',
  retry: { maximumAttempts: 2 },
});

const AUDIT_CONCURRENCY = 1;

function describeActivityError(err: unknown): string {
  let current: unknown = err;
  let best = '';
  for (let depth = 0; current instanceof Error && depth < 5; depth++) {
    if (current.message && current.message !== 'Activity task failed') best = current.message;
    current = (current as Error).cause;
  }
  return best || (err instanceof Error ? err.message : String(err));
}

async function auditAll(urls: string[], skipLighthouse: Set<string>): Promise<PageAuditOutcome[]> {
  const results: PageAuditOutcome[] = [];
  for (let i = 0; i < urls.length; i += AUDIT_CONCURRENCY) {
    const batch = urls.slice(i, i + AUDIT_CONCURRENCY);
    const batchResults = await Promise.all(
      batch.map(async (url): Promise<PageAuditOutcome> => {
        try {
          return await (skipLighthouse.has(url) ? heavy.auditLiveUrl(url, { skipLighthouse: true }) : heavy.auditLiveUrl(url));
        } catch (err) {
          if (wf.isCancellation(err)) throw err;
          return { url, ok: false, error: describeActivityError(err) };
        }
      }),
    );
    results.push(...batchResults);
  }
  return results;
}

async function recheckLowPerformance(
  outcomes: PageAuditOutcome[],
): Promise<{ outcomes: PageAuditOutcome[]; samples: Map<string, number[]> }> {
  const samples = new Map<string, number[]>();
  const flagged = outcomes.filter(
    (p) => p.ok && !p.lighthouseSkipped && (p.scores.performance ?? 0) < PERFORMANCE_PASS_THRESHOLD,
  );
  if (flagged.length === 0) return { outcomes, samples };
  wf.deprecatePatch(PERFORMANCE_RECHECK_PATCH);

  const rechecked = new Map<string, PageAuditOutcome>();
  for (const page of flagged) {
    if (!page.ok) continue;
    const taken = [page.scores.performance ?? 0];
    for (let n = 0; n < 2; n++) {
      try {
        const again = await heavy.auditLiveUrl(page.url);
        if (again.ok && typeof again.scores.performance === 'number') taken.push(again.scores.performance);
      } catch (err) {
        if (wf.isCancellation(err)) throw err;
      }
    }
    samples.set(page.url, taken);
    rechecked.set(page.url, {
      ...page,
      scores: { ...page.scores, performance: performanceFromSamples(taken) },
    });
  }
  return { outcomes: outcomes.map((p) => rechecked.get(p.url) ?? p), samples };
}

export async function scorecardAuditWorkflow(input: ScorecardAuditInput): Promise<ScorecardAuditResult> {
  const scheduled = input.triggeredBy === 'schedule';

  if (scheduled) {
    const usage = await light.alerting.checkActionUsage();
    wf.log.info('action usage checked', {
      ok: usage.ok,
      sent: usage.sent,
      foregroundPerSecond: usage.foregroundPerSecond,
      summary: usage.summary,
    });
  }

  let ran: RanScorecard;
  try {
    ran = await runScorecardAudit(input);
  } catch (err) {
    if (wf.isCancellation(err)) throw err;
    await light.alerting.reportRunHealth({
      signal: scheduled ? 'nightly-scorecard' : 'run-shape',
      shape: {
        ok: false,
        summary:
          `Scorecard run (${input.triggeredBy}) failed: ${describeActivityError(err)}. ` +
          'How much of the run survived depends on where it died: a failure before step 4 wrote ' +
          'nothing at all, and one at the archive leg may have opened a run-log PR already. The ' +
          'workflow history in Temporal Cloud names the failing activity.',
      },
    });
    throw err;
  }

  if (!scheduled && ran.shape.ok) wf.deprecatePatch(RUN_SHAPE_RECOVERY_PATCH);
  const outcome = await light.alerting.reportRunHealth({
    signal: scheduled ? 'nightly-scorecard' : 'run-shape',
    shape: ran.shape,
  });
  wf.log.info('run health reported', {
    ok: ran.shape.ok,
    signal: outcome.signal,
    sent: outcome.sent,
  });

  if (ran.pendingMerge) {
    wf.deprecatePatch(SCORECARD_AUTO_MERGE_PATCH);
    const merge = await mergeRunLogPr(ran.pendingMerge);
    if (merge.merged) {
      ran.result.mergeSha = merge.mergeSha;
    } else {
      ran.result.mergeRefusal = `${merge.condition}: ${merge.detail}`;
      await light.alerting.reportRunHealth({
        signal: scheduled ? 'nightly-scorecard' : 'run-shape',
        shape: scorecardRunShape({ ...ran.shapeInput, merge }),
      });
    }
  }

  return ran.result;
}

interface PendingMerge {
  prUrl: string;
  prNumber: number;
  branch: string;
  headSha: string;
  archivePath?: string;
}

interface RanScorecard {
  result: ScorecardAuditResult;
  shape: RunShape;
  shapeInput: ScorecardShapeInput;
  pendingMerge?: PendingMerge;
}

async function mergeRunLogPr(pending: PendingMerge): Promise<ScorecardMergeShape> {
  const refuse = (condition: string, detail: string): ScorecardMergeShape => ({
    merged: false,
    condition,
    detail,
    prUrl: pending.prUrl,
  });
  try {
    let passingReads = 0;
    for (let poll = 1; poll <= MERGE_POLL_LIMIT && passingReads < 2; poll++) {
      const checks = await light.checking.readScorecardPrChecks(pending.headSha);
      if (checks.state === 'failing') return refuse('checks-failed', `failing: ${checks.failing.join(', ')}`);
      passingReads = checks.state === 'passing' ? passingReads + 1 : 0;
      if (passingReads < 2 && poll < MERGE_POLL_LIMIT) await wf.sleep(MERGE_POLL_INTERVAL);
    }
    if (passingReads < 2) {
      return refuse('checks-pending', `the checks did not pass twice in a row within ${MERGE_POLL_LIMIT} polls`);
    }
    const outcome = await light.merging.mergeScorecardPr({
      prNumber: pending.prNumber,
      branch: pending.branch,
      expectedHeadSha: pending.headSha,
      ...(pending.archivePath !== undefined ? { archivePath: pending.archivePath } : {}),
    });
    return outcome.merged
      ? { merged: true, mergeSha: outcome.mergeSha, prUrl: pending.prUrl }
      : refuse(outcome.condition, outcome.detail);
  } catch (err) {
    if (wf.isCancellation(err)) throw err;
    return refuse('error', describeActivityError(err));
  }
}

async function runScorecardAudit(input: ScorecardAuditInput): Promise<RanScorecard> {
  const overridden = Boolean(input.urls && input.urls.length > 0);
  const resolved = overridden
    ? (input.urls as string[])
    : await light.resolving.resolveAuditUrls(input.sitemapUrl);
  const plan: AuditPlan = Array.isArray(resolved) ? { urls: resolved, skip: [], lastmod: {} } : resolved;
  const urls = [...plan.urls].sort();

  const published = await light.reading.readPublishedScorecard();
  const guard = checkAuditSet({
    resolvedCount: urls.length,
    previousCount: published?.pageCount,
    overridden,
    allowShrink: input.allowShrink === true,
  });
  wf.log.info('scorecard audit set resolved', {
    count: urls.length,
    previousCount: published?.pageCount,
    overridden,
    allowShrink: input.allowShrink === true,
    lighthouseSkipped: plan.skip.length,
    guard: guard.reason,
    urls,
  });
  if (!guard.ok) {
    throw wf.ApplicationFailure.nonRetryable(guard.reason, 'AuditSetGuard');
  }

  const firstPass = await auditAll(urls, new Set(plan.skip));
  const { outcomes, samples } = await recheckLowPerformance(firstPass);
  const perPage = carrySkippedScores(outcomes, plan.carried);

  const metrics = aggregate(perPage);
  const stamp = await light.resolving.resolveRunStamp(input.timeZone);
  const iso = input.date ?? stamp.iso;
  const timestamp = stamp.timestamp;
  const perPageSummary = perPage.map((p) =>
    p.ok
      ? {
          url: p.url,
          scores: p.scores,
          axeViolations: p.axeViolations,
          ...(p.agenticChecks && !p.lighthouseSkipped ? { agenticChecks: pageCheckResults(p.agenticChecks) } : {}),
          ...(p.readingBudget ? { readingBudget: p.readingBudget } : {}),
          ...(samples.has(p.url) ? { performanceSamples: samples.get(p.url) } : {}),
          ...(p.lighthouseSkipped ? { lighthouseSkipped: true as const } : {}),
          ...(plan.lastmod[p.url] && (p.lighthouseSkipped || lighthousePassed(p.scores))
            ? { lighthouseLastmod: plan.lastmod[p.url] }
            : {}),
        }
      : { url: p.url, scores: {}, axeViolations: 0 },
  );
  const readingBudget = summariseReadingBudget(perPage);

  const scope = `${urls.length} live page${urls.length === 1 ? '' : 's'}`;
  const tools = [summariseLighthouseTool(perPage), summariseAxeTool(perPage)];
  const auditedCount = perPage.filter((p) => p.ok && !p.lighthouseSkipped).length;
  const mixedVersions = lighthouseVersionCounts(perPage).length > 1;
  if (mixedVersions) wf.deprecatePatch(MIXED_LIGHTHOUSE_PATCH);
  const gateDecision: PublishDecision =
    auditedCount === 0
      ? {
          decision: 'no-op',
          reason:
            `the auditor read 0 of ${perPage.length} pages, so the run measured the worker, ` +
            'not the site; no run-log PR',
        }
      : mixedVersions
        ? {
            decision: 'no-op',
            reason:
              'the pages were measured by different Lighthouse versions, so the run is not one ' +
              'measurement of the site; no run-log PR',
          }
        : decidePublish({ iso, metrics, scope, tools }, published, input.maxAgeDays);
  const decidedByGate = auditedCount > 0 && !mixedVersions;
  const publishEveryNight =
    gateDecision.decision === 'no-op' && decidedByGate && input.triggeredBy === 'schedule' && input.publishMode === 'pr';
  if (publishEveryNight) wf.deprecatePatch(NIGHTLY_PUBLISH_PATCH);
  const decision: PublishDecision = publishEveryNight
    ? decidePublish({ iso, metrics, scope, tools }, published, input.maxAgeDays, { everyNight: true })
    : gateDecision;

  const candidate: Omit<ScorecardRunRecord, 'id'> = {
    iso,
    timestamp,
    scope,
    tools,
    entry: input.triggeredBy === 'schedule' ? 'Nightly · automated' : 'Manual · intentional',
    commentary: withNote(input.note, buildCommentary(perPage, metrics, decision, published?.metrics)),
    metrics,
    ...(readingBudget ? { readingBudget } : {}),
  };

  const shapeInput: ScorecardShapeInput = {
    pages: perPage.map((p) => ({
      url: p.url,
      ok: p.ok,
      error: p.ok ? undefined : p.error,
      lighthouseVersion: mixedVersions && p.ok ? p.lighthouseVersion : undefined,
    })),
    decision: decision.decision,
    iso,
  };
  const failedCount = perPage.filter((p) => !p.ok).length;

  let prUrl: string | undefined;
  let pendingMerge: PendingMerge | undefined;
  let heldPr: string | undefined;
  let archivedInPr = false;
  let record: ScorecardRunRecord = { ...candidate, id: iso };
  if (decision.decision === 'open-pr' && input.publishMode === 'pr') {
    const held = !scorecardRunShape(shapeInput).ok;
    if (held) wf.deprecatePatch(HOLD_UNHEALTHY_PATCH);
    wf.deprecatePatch(ARCHIVE_IN_PR_PATCH);
    const opened = await light.publishing.publishScorecardRun({
      record: candidate,
      perPage: perPageSummary,
      archive: { decision: decision.decision, reason: decision.reason },
      ...(held ? { held: { failedPages: failedCount, totalPages: perPage.length } } : {}),
    });
    prUrl = opened.prUrl;
    record = { ...candidate, id: opened.id };
    archivedInPr = opened.committed !== false;
    if (held) {
      heldPr = opened.prUrl;
    } else if (opened.committed === true && opened.prNumber !== undefined && opened.headSha !== undefined) {
      pendingMerge = {
        prUrl: opened.prUrl,
        prNumber: opened.prNumber,
        branch: opened.branch,
        headSha: opened.headSha,
        ...(opened.archivePath !== undefined ? { archivePath: opened.archivePath } : {}),
      };
    }
  }

  if (!archivedInPr) {
    await light.archiving.archiveScorecardRun({
      ...record,
      perPage: perPageSummary,
      decision: decision.decision,
      reason: decision.reason,
      prUrl,
      dryRun: input.publishMode === 'dry-run',
    });
  }

  const result: ScorecardAuditResult = {
    decision: decision.decision,
    reason: decision.reason,
    prUrl,
    record,
    perPage: perPageSummary,
  };
  if (heldPr !== undefined) {
    result.mergeRefusal =
      `unhealthy-run: ${failedCount} of ${perPage.length} page(s) could not be audited, ` +
      'so the pull request is held open for a person';
  }
  return {
    result,
    shape: scorecardRunShape(heldPr !== undefined ? { ...shapeInput, held: { prUrl: heldPr } } : shapeInput),
    shapeInput,
    pendingMerge,
  };
}

function describeChangeDelta(decision: PublishDecision): string | undefined {
  const { reason } = decision;

  const statusFlip = reason.match(/^(.+) (Pass|Partial|Fail)→(Pass|Partial|Fail)$/);
  if (statusFlip) {
    const [, name, from, to] = statusFlip;
    return `${name} moved from ${from} to ${to}`;
  }

  const performanceMove = reason.match(/^Performance (\d+(?:\.\d+)?)→(\d+(?:\.\d+)?)$/);
  if (performanceMove) {
    const [, from, to] = performanceMove;
    const verb = Number(to) > Number(from) ? 'rose' : Number(to) < Number(from) ? 'fell' : 'held';
    return `Performance ${verb} from ${from} to ${to}`;
  }

  const ratioMove = reason.match(/^(.+) (\d+)\/(\d+)→(\d+)\/(\d+)$/);
  if (ratioMove) {
    const [, name, prevValue, prevMax, nextValue, nextMax] = ratioMove;
    const verb = Number(nextValue) > Number(prevValue) ? 'rose' : Number(nextValue) < Number(prevValue) ? 'fell' : 'held';
    return `${name} ${verb} from ${prevValue}/${prevMax} to ${nextValue}/${nextMax}`;
  }

  const newMetric = reason.match(/^(.+) is a new metric$/);
  if (newMetric) {
    return `${newMetric[1]} is a new metric this run`;
  }

  const coverageMove = reason.match(/^Coverage (\d+)→(\d+) pages$/);
  if (coverageMove) {
    const [, from, to] = coverageMove;
    const verb = Number(to) > Number(from) ? 'rose' : 'fell';
    return `Coverage ${verb} from ${from} to ${to} pages`;
  }

  const toolsMove = reason.match(/^Tools (.+)→(.+)$/);
  if (toolsMove) {
    const [, from, to] = toolsMove;
    return `Measured with ${to} rather than ${from}`;
  }

  return undefined;
}

function withNote(note: string | undefined, draft: string): string {
  const trimmed = note?.trim();
  if (!trimmed) return draft;
  const punctuated = /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
  return `${punctuated} ${draft}`;
}

function agenticCheckNames(metrics: ScorecardRunRecord['metrics'] | undefined): string[] {
  const description = metrics?.find((m) => m.name === 'Agentic Browsing')?.description ?? '';
  const match = description.match(/ pass: (.+?)(?: — |\.(?:\s|$))/);
  return match ? match[1].split(', ') : [];
}

function describeDroppedChecks(
  metrics: ScorecardRunRecord['metrics'],
  published: ScorecardRunRecord['metrics'] | undefined,
): string | undefined {
  const now = new Set(agenticCheckNames(metrics));
  const dropped = agenticCheckNames(published).filter((n) => !now.has(n));
  const current = metrics.find((m) => m.name === 'Agentic Browsing');
  if (dropped.length === 0 || !current) return undefined;
  return `${dropped.join(' and ')} applied on no page, so ${current.value} of ${current.maximum} remaining Agentic Browsing checks pass`;
}

export function buildCommentary(
  perPage: PageAuditOutcome[],
  metrics: ScorecardRunRecord['metrics'],
  decision: PublishDecision,
  publishedMetrics?: ScorecardRunRecord['metrics'],
): string {
  const failedPages = perPage.filter((p) => !p.ok);
  if (failedPages.length > 0) {
    return `${failedPages.length} of ${perPage.length} page(s) could not be audited (${failedPages.map((p) => p.url).join(', ')}), which blocks a green Scorecard by design.`;
  }

  const worst = metrics.filter((m) => m.status !== 'Pass');
  const pageCount = perPage.length;
  const summary =
    worst.length === 0
      ? `all ${pageCount} page${pageCount === 1 ? '' : 's'} passed all four public metrics`
      : worst
          .map((m) => {
            const description = m.description?.trim().replace(/\.+$/, '') ?? '';
            const axe = /^\d+ axe violations?\b/.test(description) ? `, ${description}` : '';
            return `${m.name}: ${m.value}/${m.maximum}${axe} (${m.status})`;
          })
          .join('; ');

  const changeDelta = describeChangeDelta(decision);
  const dropped = describeDroppedChecks(metrics, publishedMetrics);
  const delta = dropped
    ? changeDelta && !changeDelta.startsWith('Agentic Browsing')
      ? `${dropped}; ${changeDelta}`
      : dropped
    : changeDelta;
  const combined = delta ? `${delta}; ${summary}` : summary;
  return `${combined.charAt(0).toUpperCase()}${combined.slice(1)}.`;
}
