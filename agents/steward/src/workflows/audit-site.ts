import * as wf from '@temporalio/workflow';
import type { publicAuditActivities } from '../hosted-registry.js';
import type { AuditResult } from '../lib/agent-audit/result.js';
import {
  AUDIT_TASK_QUEUE as QUEUE_AUDIT,
  DEFAULT_MAX_PAGES,
  DEFAULT_PAGE_TIMEOUT_MS,
  MIN_PAGE_BUDGET_MS,
  type AuditSiteInput,
  type AuditSiteState,
  type AuditStep,
  type AuditTier,
} from '../lib/agent-audit/deep-contract.js';
import type { RenderedPageOutcome, SkippedPage } from '../lib/agent-audit/deep-assemble.js';

export type {
  AuditProgress,
  AuditSiteInput,
  AuditSiteState,
  AuditStep,
  AuditTier,
  StepState,
} from '../lib/agent-audit/deep-contract.js';

export const getAuditState = wf.defineQuery<AuditSiteState>('getAuditState');

const FAST_TIMEOUT = '6 minutes';

const FETCH_TIMEOUT = '8 minutes';

const PAGE_TIMEOUT = '5 minutes';

const fetching = wf.proxyActivities<Pick<typeof publicAuditActivities, 'auditSiteFetchChecks'>>({
  taskQueue: QUEUE_AUDIT,
  startToCloseTimeout: FETCH_TIMEOUT,
  heartbeatTimeout: '15 seconds',
  retry: { maximumAttempts: 1 },
});

const fast = wf.proxyActivities<Pick<typeof publicAuditActivities, 'auditSiteFast'>>({
  taskQueue: QUEUE_AUDIT,
  startToCloseTimeout: FAST_TIMEOUT,
  heartbeatTimeout: '15 seconds',
  retry: { maximumAttempts: 1 },
});

const rendering = wf.proxyActivities<Pick<typeof publicAuditActivities, 'auditRenderedPage'>>({
  taskQueue: QUEUE_AUDIT,
  startToCloseTimeout: PAGE_TIMEOUT,
  heartbeatTimeout: '30 seconds',
  retry: { maximumAttempts: 2, nonRetryableErrorTypes: ['BlockedTarget'] },
});

const assembling = wf.proxyActivities<Pick<typeof publicAuditActivities, 'assembleDeepAudit'>>({
  taskQueue: QUEUE_AUDIT,
  startToCloseTimeout: '2 minutes',
  retry: { maximumAttempts: 1 },
});

function summarise(audit: AuditResult): string {
  const failed = audit.checks.filter((c) => c.status === 'fail').length;
  const errored = audit.checks.filter((c) => c.status === 'error').length;
  const findings = failed === 0 ? 'no failing checks' : `${failed} failing check${failed === 1 ? '' : 's'}`;
  const unjudged = errored === 0 ? '' : `, ${errored} the auditor could not judge`;
  return `${audit.target.origin}: ${findings}${unjudged}`;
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

function failureType(err: unknown): string | undefined {
  let current: unknown = err;
  for (let depth = 0; current instanceof Error && depth < 5; depth++) {
    if (current instanceof wf.ApplicationFailure && current.type) return current.type;
    current = (current as Error).cause;
  }
  return undefined;
}

export async function auditSiteWorkflow(input: AuditSiteInput): Promise<AuditResult> {
  const state: AuditSiteState = {
    url: input.url,
    tier: input.tier,
    phase: 'auditing',
    note:
      input.tier === 'deep'
        ? `rendering pages of ${input.url} — this takes minutes`
        : `checking ${input.url} over HTTP`,
    progress: { phase: 'fetching', steps: [], checks: [] },
  };
  wf.setHandler(getAuditState, () => state);

  const budgetMs = input.budgetSeconds * 1000;
  const audit =
    input.tier === 'deep'
      ? await runDeep(input, budgetMs, state)
      : await runFast(input, budgetMs, state);

  state.phase = 'complete';
  state.progress.phase = 'complete';
  state.note = summarise(audit);
  state.result = audit;

  wf.log.info('agent-readiness audit complete', {
    url: input.url,
    tier: input.tier,
    origin: audit.target.origin,
    requests: audit.requests,
    durationMs: audit.durationMs,
  });

  return audit;
}

async function runFast(
  input: AuditSiteInput,
  budgetMs: number,
  state: AuditSiteState,
): Promise<AuditResult> {
  const step: AuditStep = {
    id: 'fetch',
    kind: 'fetch',
    label: 'the fetch-based checks',
    state: 'running',
  };
  state.progress.steps.push(step);
  const audit = await fast.auditSiteFast(input.url, { budgetMs });
  step.state = 'done';
  state.progress.checks = audit.checks.map((c) => ({ id: c.id, title: c.title, status: c.status }));
  return audit;
}

async function runDeep(
  input: AuditSiteInput,
  budgetMs: number,
  state: AuditSiteState,
): Promise<AuditResult> {
  const startedMs = Date.now();
  const fetchStep: AuditStep = {
    id: 'fetch',
    kind: 'fetch',
    label: 'the fetch-based checks',
    state: 'running',
  };
  state.progress.steps.push(fetchStep);

  const fetched = await fetching.auditSiteFetchChecks(input.url, {
    budgetMs,
    maxPages: DEFAULT_MAX_PAGES,
  });
  fetchStep.state = 'done';
  state.progress.checks = fetched.result.checks.map((c) => ({
    id: c.id,
    title: c.title,
    status: c.status,
  }));
  state.progress.phase = 'rendering';

  const pageSteps = fetched.sample.map(
    (candidate): AuditStep => ({
      id: `page:${candidate.url}`,
      kind: 'page',
      label: `${candidate.url} rendered in a browser`,
      state: 'pending',
    }),
  );
  state.progress.steps.push(...pageSteps);
  state.note = `rendering ${fetched.sample.length} page(s) of ${fetched.result.target.origin}`;

  const pages: RenderedPageOutcome[] = [];
  const skipped: SkippedPage[] = [];
  const progressNotes: string[] = [];
  let browserFailure: string | null = null;

  for (let i = 0; i < fetched.sample.length; i++) {
    const candidate = fetched.sample[i];
    const step = pageSteps[i];

    if (candidate.disallowedBy) {
      skipped.push({ url: candidate.url, reason: candidate.disallowedBy, robots: true });
      step.state = 'skipped';
      step.detail = candidate.disallowedBy;
      continue;
    }

    const remaining = budgetMs - (Date.now() - startedMs);
    if (remaining < MIN_PAGE_BUDGET_MS) {
      const reason =
        `the audit's shared time budget had ${(remaining / 1000).toFixed(1)}s left, ` +
        `less than the ${MIN_PAGE_BUDGET_MS / 1000}s a page needs`;
      skipped.push({ url: candidate.url, reason, robots: false });
      step.state = 'skipped';
      step.detail = reason;
      continue;
    }

    const slice = Math.min(DEFAULT_PAGE_TIMEOUT_MS, remaining);
    step.state = 'running';
    try {
      pages.push(await rendering.auditRenderedPage({ url: candidate.url, timeoutMs: slice }));
      step.state = 'done';
    } catch (err) {
      const detail = describeActivityError(err);
      step.state = 'failed';
      step.detail = detail;
      if (failureType(err) === 'BlockedTarget') {
        skipped.push({ url: candidate.url, reason: detail, robots: false });
        continue;
      }
      browserFailure = detail;
      progressNotes.push(
        `Deep tier: neither tool produced a result for ${candidate.url} (${detail}), so the ` +
          'remaining pages were not attempted. The fast-tier checks above are unaffected.',
      );
      for (const later of pageSteps.slice(i + 1)) {
        later.state = 'skipped';
        later.detail = 'the browser did not produce a result for an earlier page';
      }
      break;
    }

    const rendered = pages[pages.length - 1];
    if (rendered.timedOut) {
      progressNotes.push(
        `Deep tier: ${candidate.url} did not finish rendering inside its ${Math.round(slice / 1000)}s slice of ` +
          'the budget. That is a fact about this page, not about the browser, so the remaining ' +
          'pages were still attempted.',
      );
    }
  }

  const assemblyStep: AuditStep = {
    id: 'assembly',
    kind: 'assembly',
    label: 'assembling the report',
    state: 'running',
  };
  state.progress.steps.push(assemblyStep);
  state.progress.phase = 'assembling';

  const audit = await assembling.assembleDeepAudit({
    fast: fetched.result,
    pages,
    skipped,
    sample: fetched.sample.map((c) => c.url),
    available: fetched.available,
    browserFailure,
    progressNotes,
  });
  assemblyStep.state = 'done';
  state.progress.checks = audit.checks.map((c) => ({ id: c.id, title: c.title, status: c.status }));
  return audit;
}
