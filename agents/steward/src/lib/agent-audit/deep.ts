import {
  assertConnectableUrl,
  AUDIT_USER_AGENT,
  BlockedTargetError,
  type FetchPolicy,
} from './safe-fetch.js';
import { startVettingProxy, type VettingProxy } from './vetting-proxy.js';
import { excerpt, type CheckResult } from './result.js';
import {
  assembleDeepChecks,
  blockedNotes,
  capNote,
  coverageNotes,
  MAX_BLOCKED_LISTED,
  reduceLighthouse,
  reduceViolations,
  toolVersions,
  type BlockedRequests,
  type RenderedPageOutcome,
  type SkippedPage,
} from './deep-assemble.js';
import { DEFAULT_MAX_PAGES, DEFAULT_PAGE_TIMEOUT_MS, MIN_PAGE_BUDGET_MS } from './deep-contract.js';
import type { AxeViolation, LighthouseLike } from '../audit-map.js';

export { DEFAULT_MAX_PAGES, DEFAULT_PAGE_TIMEOUT_MS, MIN_PAGE_BUDGET_MS };

export { SCORE_FLOOR } from './deep-assemble.js';

export interface DeepRunners {
  lighthouse(url: string, timeoutMs: number, proxy: VettingProxy): Promise<LighthouseLike>;
  axe(url: string, timeoutMs: number, proxy: VettingProxy): Promise<AxeViolation[]>;
}

export interface DeepOptions {
  maxPages?: number;
  pageTimeoutMs?: number;
  runners?: DeepRunners;
}

export interface DeepContext {
  candidates: string[];
  remainingMs(): number;
  policy: FetchPolicy;
  robotsDetail(url: string): Promise<string | null>;
}

export const LIGHTHOUSE_LOAD_WAIT_MS = 45_000;

export const LIGHTHOUSE_GATHER_MARGIN_MS = 30_000;

export function lighthouseLoadWait(leftMs: number, capMs: number = LIGHTHOUSE_LOAD_WAIT_MS): number {
  const wait = Math.min(capMs, Math.max(leftMs - LIGHTHOUSE_GATHER_MARGIN_MS, leftMs / 2));
  return Math.min(wait, leftMs);
}

export type AuditEngine = Pick<typeof import('../audit-engine.js'), 'runLighthouse' | 'runAxe'>;

export function defaultRunners(
  loadEngine: () => Promise<AuditEngine> = () => import('../audit-engine.js'),
  loadWaitCapMs: number = LIGHTHOUSE_LOAD_WAIT_MS,
): DeepRunners {
  return {
    async lighthouse(url, timeoutMs, proxy) {
      const { runLighthouse } = await loadEngine();
      return runLighthouse(url, new AbortController().signal, {
        flags: { maxWaitForLoad: lighthouseLoadWait(timeoutMs, loadWaitCapMs), emulatedUserAgent: AUDIT_USER_AGENT },
        chromeFlags: [`--user-agent=${AUDIT_USER_AGENT}`, ...proxy.chromeFlags],
      });
    },
    async axe(url, timeoutMs, proxy) {
      const { runAxe } = await loadEngine();
      const controller = new AbortController();
      let expired = false;
      const timer = setTimeout(() => {
        expired = true;
        controller.abort(new Error(`axe exceeded ${timeoutMs}ms`));
      }, timeoutMs);
      try {
        return reportableViolations(
          await runAxe(url, controller.signal, {
            userAgent: AUDIT_USER_AGENT,
            chromeOptions: proxy.chromeOptions,
          }),
        );
      } catch (err) {
        if (expired) throw new DeadlineExceededError(`axe exceeded ${Math.round(timeoutMs / 1000)}s`);
        throw err;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export function reportableViolations(result: { violations: AxeViolation[]; raw: AxeViolation[] }): AxeViolation[] {
  return result.raw;
}

export class DeadlineExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeadlineExceededError';
  }
}

async function withDeadline<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new DeadlineExceededError(`${what} exceeded ${Math.round(ms / 1000)}s`)),
          ms,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function renderPage(
  url: string,
  slice: number,
  proxy: VettingProxy,
  runners: DeepRunners,
  now: () => number = Date.now,
): Promise<RenderedPageOutcome> {
  const outcome: RenderedPageOutcome = {
    url,
    scores: null,
    lighthouseVersion: null,
    lighthouseError: null,
    agenticChecks: null,
    violations: null,
    axeError: null,
    timedOut: false,
    blocked: { listed: [], total: 0 },
  };
  let axeExpired = false;
  let lighthouseExpired = false;

  const started = now();
  try {
    outcome.violations = reduceViolations(await withDeadline(runners.axe(url, slice, proxy), slice, 'axe'));
  } catch (err) {
    outcome.axeError = err instanceof Error ? err.message : String(err);
    axeExpired = err instanceof DeadlineExceededError;
  }

  const left = Math.max(0, slice - (now() - started));
  if (left <= 0) {
    outcome.lighthouseError = "no time left in this page's slice of the budget after axe";
    lighthouseExpired = true;
  } else {
    try {
      const lhr = await withDeadline(runners.lighthouse(url, left, proxy), left, 'Lighthouse');
      const reduced = reduceLighthouse(lhr);
      outcome.scores = reduced.scores;
      outcome.lighthouseVersion = reduced.version;
      outcome.agenticChecks = reduced.agenticChecks;
      outcome.lighthouseWarning = reduced.warning;
    } catch (err) {
      outcome.lighthouseError = err instanceof Error ? err.message : String(err);
      lighthouseExpired = err instanceof DeadlineExceededError;
    }
  }

  outcome.timedOut = producedNothing(outcome) && axeExpired && lighthouseExpired;
  outcome.renderMs = Math.max(0, Math.round(now() - started));
  return outcome;
}

export function producedNothing(outcome: RenderedPageOutcome): boolean {
  return !outcome.scores && outcome.violations === null;
}

export function blockedFrom(proxy: VettingProxy): BlockedRequests {
  return {
    listed: proxy.blocked.slice(0, MAX_BLOCKED_LISTED).map((b) => ({ url: b.url, reason: b.reason })),
    total: proxy.blocked.length,
  };
}

export async function refusalFor(url: string, policy: FetchPolicy): Promise<string | null> {
  try {
    await assertConnectableUrl(url, policy);
    return null;
  } catch (err) {
    return err instanceof BlockedTargetError ? err.reason : String(err);
  }
}

export interface DeepOutcome {
  checks: CheckResult[];
  notes: string[];
  renderedPages: number;
  sampledPages: number;
}

export async function runDeepChecks(ctx: DeepContext, opts: DeepOptions = {}): Promise<DeepOutcome> {
  const proxy = await startVettingProxy(ctx.policy);
  try {
    const outcome = await renderSample(ctx, opts, proxy);
    return { ...outcome, notes: [...outcome.notes, ...blockedNotes(blockedFrom(proxy))] };
  } finally {
    await proxy.close();
  }
}

async function renderSample(ctx: DeepContext, opts: DeepOptions, proxy: VettingProxy): Promise<DeepOutcome> {
  const maxPages = opts.maxPages ?? DEFAULT_MAX_PAGES;
  const pageTimeoutMs = opts.pageTimeoutMs ?? DEFAULT_PAGE_TIMEOUT_MS;
  const runners = opts.runners ?? defaultRunners();
  const versions = toolVersions();

  const notes: string[] = [];
  const sample = ctx.candidates.slice(0, maxPages);
  const cap = capNote(ctx.candidates.length, sample.length);
  if (cap) notes.push(cap);

  const results: RenderedPageOutcome[] = [];
  const skipped: SkippedPage[] = [];
  let browserFailure: string | null = null;

  for (const url of sample) {
    const remaining = ctx.remainingMs();
    if (remaining < MIN_PAGE_BUDGET_MS) {
      skipped.push({
        url,
        reason:
          `the audit's shared time budget had ${(remaining / 1000).toFixed(1)}s left, ` +
          `less than the ${MIN_PAGE_BUDGET_MS / 1000}s a page needs`,
        robots: false,
      });
      continue;
    }

    const robots = await ctx.robotsDetail(url);
    if (robots) {
      skipped.push({ url, reason: robots, robots: true });
      continue;
    }
    const refusal = await refusalFor(url, ctx.policy);
    if (refusal) {
      skipped.push({ url, reason: refusal, robots: false });
      continue;
    }

    const slice = Math.min(pageTimeoutMs, ctx.remainingMs());
    const outcome = await renderPage(url, slice, proxy, runners);
    const nothing = producedNothing(outcome);
    results.push(outcome);

    if (results.length === 1 && nothing && !outcome.timedOut) {
      browserFailure = outcome.lighthouseError ?? outcome.axeError ?? 'the browser produced no result';
      notes.push(
        `Deep tier: neither tool produced a result for the first sampled page (${excerpt(browserFailure, 160)}), ` +
          'so the remaining pages were not attempted. The fast-tier checks above are unaffected.',
      );
      break;
    }
    if (outcome.timedOut) {
      notes.push(
        `Deep tier: ${url} did not finish rendering inside its ${Math.round(slice / 1000)}s slice of ` +
          'the budget. That is a fact about this page, not about the browser, so the remaining ' +
          'pages were still attempted.',
      );
    }
  }

  notes.push(...coverageNotes({ sample, rendered: results.length, skipped, pages: results }));

  const checks = assembleDeepChecks({
    pages: results,
    skipped,
    sampled: sample.length,
    browserFailure,
    axeVersion: versions.axe,
  });
  return { checks, notes, renderedPages: results.length, sampledPages: sample.length };
}
