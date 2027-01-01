import { ApplicationFailure, Context } from '@temporalio/activity';
import { log } from '../lib/logger.js';
import { withHeartbeat } from './heartbeat.js';
import {
  assembleResult,
  runFastAudit,
  runFetchChecks,
  type FetchChecksOutcome,
} from '../lib/agent-audit/checks.js';
import {
  blockedFrom,
  defaultRunners,
  producedNothing,
  refusalFor,
  renderPage,
} from '../lib/agent-audit/deep.js';
import {
  assembleDeepChecks,
  blockedNotes,
  capNote,
  coverageNotes,
  mergeBlocked,
  toolVersions,
  type RenderedPageOutcome,
  type SkippedPage,
} from '../lib/agent-audit/deep-assemble.js';
import { reportIntegrity } from '../lib/agent-audit/report-shape.js';
import { sendHealthPing } from '../lib/health-ping.js';
import { deepAuditShape } from '../lib/run-health.js';
import { BLOCKED_TARGET } from '../lib/agent-audit/deep-contract.js';
import { startVettingProxy } from '../lib/agent-audit/vetting-proxy.js';
import { BlockedTargetError, DEFAULT_POLICY } from '../lib/agent-audit/safe-fetch.js';
import type { AuditResult } from '../lib/agent-audit/result.js';

export interface AuditActivityOptions {
  budgetMs?: number;
}

function engineOptions(options: AuditActivityOptions, signal: AbortSignal) {
  return options.budgetMs === undefined
    ? { signal }
    : { signal, policy: { totalBudgetMs: options.budgetMs } };
}

function throwIfCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason;
}

function asBlockedFailure(err: unknown, signal: AbortSignal): never {
  throwIfCancelled(signal);
  if (err instanceof BlockedTargetError) {
    throw ApplicationFailure.nonRetryable(`refused to audit ${err.url}: ${err.reason}`, BLOCKED_TARGET);
  }
  throw err;
}

function logAudit(activity: string, audit: AuditResult, tier: string): void {
  log.info(
    {
      activity,
      origin: audit.target.origin,
      requests: audit.requests,
      browserPages: audit.browserPages,
      durationMs: audit.durationMs,
      failed: audit.checks.filter((c) => c.status === 'fail').map((c) => c.id),
    },
    `${tier} agent-readiness audit complete`,
  );
}

export async function auditSiteFast(
  input: string,
  options: AuditActivityOptions = {},
): Promise<AuditResult> {
  const signal = Context.current().cancellationSignal;
  return withHeartbeat(`fast audit of ${input}`, async () => {
    try {
      const audit = await runFastAudit(input, engineOptions(options, signal));
      throwIfCancelled(signal);
      logAudit('auditSiteFast', audit, 'fast');
      return audit;
    } catch (err) {
      return asBlockedFailure(err, signal);
    }
  });
}

export interface FetchChecksOptions extends AuditActivityOptions {
  maxPages: number;
}

export async function auditSiteFetchChecks(
  input: string,
  options: FetchChecksOptions,
): Promise<FetchChecksOutcome> {
  const signal = Context.current().cancellationSignal;
  return withHeartbeat(`fetch checks for ${input}`, async () => {
    try {
      const outcome = await runFetchChecks(input, {
        ...engineOptions(options, signal),
        maxPages: options.maxPages,
      });
      throwIfCancelled(signal);
      logAudit('auditSiteFetchChecks', outcome.result, 'fetch-pass');
      return outcome;
    } catch (err) {
      return asBlockedFailure(err, signal);
    }
  });
}

export interface RenderPageInput {
  url: string;
  timeoutMs: number;
}

export async function auditRenderedPage(input: RenderPageInput): Promise<RenderedPageOutcome> {
  return withHeartbeat(`rendering ${input.url}`, async () => {
    const policy = DEFAULT_POLICY;
    const refusal = await refusalFor(input.url, policy);
    if (refusal) {
      throw ApplicationFailure.nonRetryable(
        `refused to render ${input.url}: ${refusal}`,
        BLOCKED_TARGET,
      );
    }

    const proxy = await startVettingProxy(policy);
    try {
      const outcome = await renderPage(input.url, input.timeoutMs, proxy, defaultRunners());
      outcome.blocked = blockedFrom(proxy);
      outcome.attempt = Context.current().info.attempt;
      if (producedNothing(outcome) && !outcome.timedOut) {
        throw ApplicationFailure.create({
          message:
            outcome.lighthouseError ?? outcome.axeError ?? 'the browser produced no result',
          type: 'BrowserUnavailable',
        });
      }
      log.info(
        {
          activity: 'auditRenderedPage',
          url: input.url,
          scored: outcome.scores !== null,
          violations: outcome.violations?.length ?? null,
          timedOut: outcome.timedOut,
        },
        'rendered one page of a deep audit',
      );
      return outcome;
    } finally {
      await proxy.close();
    }
  });
}

export interface AssembleDeepAuditInput {
  fast: AuditResult;
  pages: RenderedPageOutcome[];
  skipped: SkippedPage[];
  sample: string[];
  available: number;
  browserFailure: string | null;
  progressNotes: string[];
}

export async function assembleDeepAudit(input: AssembleDeepAuditInput): Promise<AuditResult> {
  const { fast, pages, skipped } = input;
  const checks = [
    ...fast.checks,
    ...assembleDeepChecks({
      pages,
      skipped,
      sampled: input.sample.length,
      browserFailure: input.browserFailure,
      axeVersion: toolVersions().axe,
    }),
  ];
  const cap = capNote(input.available, input.sample.length);
  const notes = [
    ...fast.notes,
    ...(cap ? [cap] : []),
    ...input.progressNotes,
    ...coverageNotes({ sample: input.sample, rendered: pages.length, skipped, pages }),
    ...blockedNotes(mergeBlocked(pages)),
  ];

  const integrity = reportIntegrity({ sampled: input.sample.length, rendered: pages.length });

  const audit = assembleResult({
    input: fast.target.input,
    origin: fast.target.origin,
    startedAt: fast.startedAt,
    finishedAt: new Date().toISOString(),
    requests: fast.requests,
    browserPages: pages.length,
    integrity,
    checks,
    notes,
  });
  logAudit('assembleDeepAudit', audit, 'deep');

  const shape = deepAuditShape({
    origin: audit.target.origin,
    sampled: input.sample.length,
    rendered: pages.length,
  });
  await sendHealthPing('run-shape', shape);

  return audit;
}
