import type { AgenticCheck } from './audit-map.js';
import type { ReadingBudget } from './agent-audit/reading-budget.js';

export type ScorecardStatus = 'Pass' | 'Partial' | 'Fail';

export interface ScorecardMetric {
  name: string;
  value: string;
  maximum: string;
  status: ScorecardStatus;
  description: string;
}

export type PageAuditOutcome =
  | {
      url: string;
      ok: true;
      scores: Record<string, number>;
      agenticChecks: AgenticCheck[];
      axeViolations: number;
      readingBudget?: ReadingBudget;
      lighthouseVersion?: string;
      axeVersion?: string;
      lighthouseSkipped?: true;
    }
  | {
      url: string;
      ok: false;
      error: string;
    };

export interface ScorecardReadingBudget {
  pages: number;
  text: { lowest: number; url: string };
  markdown: { lowest: number; url: string } | null;
}

export function summariseReadingBudget(perPage: PageAuditOutcome[]): ScorecardReadingBudget | undefined {
  let text: { lowest: number; url: string } | undefined;
  let markdown: { lowest: number; url: string } | undefined;
  let pages = 0;
  for (const page of perPage) {
    if (!page.ok || !page.readingBudget) continue;
    pages += 1;
    const { readingBudget } = page;
    if (!text || readingBudget.text.share < text.lowest) {
      text = { lowest: readingBudget.text.share, url: page.url };
    }
    if (readingBudget.markdown && (!markdown || readingBudget.markdown.share < markdown.lowest)) {
      markdown = { lowest: readingBudget.markdown.share, url: page.url };
    }
  }
  if (!text) return undefined;
  return { pages, text, markdown: markdown ?? null };
}

export const LIGHTHOUSE_TOOL_FALLBACK = 'Lighthouse 13.5';

export function summariseLighthouseTool(perPage: PageAuditOutcome[]): string {
  for (const page of perPage) {
    if (!page.ok) continue;
    const m = /^(\d+)\.(\d+)/.exec(page.lighthouseVersion ?? '');
    if (m) return `Lighthouse ${m[1]}.${m[2]}`;
  }
  return LIGHTHOUSE_TOOL_FALLBACK;
}

export function lighthouseVersionCounts(
  pages: Array<{ ok: boolean; lighthouseVersion?: string }>,
): Array<{ version: string; pages: number }> {
  const counts = new Map<string, number>();
  for (const p of pages) {
    if (!p.ok || !p.lighthouseVersion) continue;
    counts.set(p.lighthouseVersion, (counts.get(p.lighthouseVersion) ?? 0) + 1);
  }
  return [...counts].map(([version, n]) => ({ version, pages: n }));
}

export const AXE_TOOL_FALLBACK = 'axe-core 4.12';

export function summariseAxeTool(perPage: PageAuditOutcome[]): string {
  const versions = perPage.flatMap((p) => (p.ok ? [p.axeVersion] : []));
  const m = /^(\d+)\.(\d+)/.exec(versions[0] ?? '');
  return m && versions.every((v) => v !== undefined) ? `axe-core ${m[1]}.${m[2]}` : AXE_TOOL_FALLBACK;
}

export const PERFORMANCE_PASS_THRESHOLD = 95;

export function lighthousePassed(scores: Record<string, number>): boolean {
  return (
    (scores.performance ?? 0) >= PERFORMANCE_PASS_THRESHOLD && scores.accessibility === 100 && scores.seo === 100
  );
}

export interface AuditPlan {
  urls: string[];
  skip: string[];
  lastmod: Record<string, string>;
  carried?: Record<string, Record<string, number>>;
}

export interface PriorLighthouse {
  iso: string;
  rows: Array<{ url: string; scores: Record<string, number>; lighthouseLastmod?: string }>;
}

export function planLighthouse(entries: Array<{ loc: string; lastmod?: string }>, prior?: PriorLighthouse): AuditPlan {
  const rows = new Map((prior?.rows ?? []).map((row) => [row.url, row]));
  const sampled = new Set<string>();
  const carried: Record<string, Record<string, number>> = {};
  const plan: AuditPlan = { urls: [], skip: [], lastmod: {}, carried };
  for (const { loc, lastmod } of [...entries].sort((a, b) => (a.loc < b.loc ? -1 : 1))) {
    plan.urls.push(loc);
    if (lastmod) plan.lastmod[loc] = lastmod;
    const segments = new URL(loc).pathname.split('/').filter(Boolean);
    const template = segments.length > 1 ? `${segments[0]}/*` : loc;
    const first = !sampled.has(template);
    sampled.add(template);
    const row = rows.get(loc);
    if (first || !prior || !row || lastmod === undefined || !lighthousePassed(row.scores)) continue;
    const unchanged = row.lighthouseLastmod ? row.lighthouseLastmod === lastmod : lastmod.slice(0, 10) < prior.iso;
    if (!unchanged) continue;
    plan.skip.push(loc);
    carried[loc] = row.scores;
  }
  return plan;
}

export function carrySkippedScores(perPage: PageAuditOutcome[], carried: AuditPlan['carried']): PageAuditOutcome[] {
  return perPage.map((page) => {
    const scores = carried?.[page.url];
    return page.ok && page.lighthouseSkipped && scores ? { ...page, scores } : page;
  });
}

export function performanceFromSamples(samples: number[]): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  if (sorted.length === 2) return sorted[0];
  return sorted[Math.floor((sorted.length - 1) / 2)];
}

interface NormalizedPage {
  scores: Record<string, number>;
  axeViolations: number;
}

function normalize(page: PageAuditOutcome): NormalizedPage {
  if (!page.ok) {
    return {
      scores: { performance: 0, accessibility: 0, seo: 0 },
      axeViolations: 1,
    };
  }
  return {
    scores: page.scores,
    axeViolations: page.axeViolations,
  };
}

function min(values: number[]): number {
  return values.length ? Math.min(...values) : 0;
}

function lighthouseCoverage(perPage: PageAuditOutcome[], scoredCount: number): string {
  const tested = perPage.filter((p) => !(p.ok && p.lighthouseSkipped)).length;
  const plural = scoredCount === 1 ? '' : 's';
  return tested === scoredCount
    ? `${scoredCount} tested page${plural}`
    : `${scoredCount} page${plural}, ${tested} of them tested in this run`;
}

export function aggregate(perPage: PageAuditOutcome[]): ScorecardMetric[] {
  const pages = perPage.map(normalize);
  const scored = perPage
    .filter((p) => !(p.ok && p.lighthouseSkipped && Object.keys(p.scores).length === 0))
    .map(normalize);
  const pageCount = perPage.length;
  const coverage = lighthouseCoverage(perPage, scored.length);

  const a11yScores = scored.map((p) => p.scores.accessibility ?? 0);
  const minA11y = min(a11yScores);
  const totalAxeViolations = pages.reduce((n, p) => n + p.axeViolations, 0);
  const accessibility: ScorecardMetric = {
    name: 'Accessibility',
    value: String(minA11y),
    maximum: '100',
    status: minA11y === 100 && totalAxeViolations === 0 ? 'Pass' : 'Fail',
    description:
      totalAxeViolations > 0
        ? `${totalAxeViolations} axe violation${totalAxeViolations === 1 ? '' : 's'} across ${pageCount} tested page${pageCount === 1 ? '' : 's'}.`
        : `The lowest Lighthouse accessibility score across ${coverage}. No automated WCAG violations.`,
  };

  const perfScores = scored.map((p) => p.scores.performance ?? 0);
  const minPerf = min(perfScores);
  const performance: ScorecardMetric = {
    name: 'Performance',
    value: String(minPerf),
    maximum: '100',
    status: minPerf >= PERFORMANCE_PASS_THRESHOLD ? 'Pass' : minPerf >= 90 ? 'Partial' : 'Fail',
    description: `The lowest Lighthouse performance score across ${coverage}.`,
  };

  const seoScores = scored.map((p) => p.scores.seo ?? 0);
  const minSeo = min(seoScores);
  const seo: ScorecardMetric = {
    name: 'SEO',
    value: String(minSeo),
    maximum: '100',
    status: minSeo === 100 ? 'Pass' : 'Fail',
    description: `The lowest Lighthouse SEO score across ${coverage}.`,
  };

  const agentic = aggregateAgentic(perPage);

  return [accessibility, performance, seo, agentic];
}

const AGENTIC_CHECK_LABELS: Record<string, string> = {
  'agent-accessibility-tree': 'accessibility tree',
  'ard-schema': 'AI catalog',
  'cumulative-layout-shift': 'layout stability',
  'llms-txt': 'llms.txt',
  'webmcp-schema-validity': 'WebMCP',
};

export function agenticCheckLabel(id: string, title?: string): string {
  return AGENTIC_CHECK_LABELS[id] ?? title ?? id;
}

export interface PageCheckResult {
  id: string;
  score: number | null;
  passed: boolean;
}

export function pageCheckResults(checks: AgenticCheck[]): PageCheckResult[] {
  return checks
    .filter((c) => c.applicable)
    .map((c) => ({ id: c.id, score: typeof c.score === 'number' ? c.score : null, passed: c.passed }));
}

function aggregateAgentic(perPage: PageAuditOutcome[]): ScorecardMetric {
  const anyPageFailed = perPage.some((p) => !p.ok);
  const okPages = perPage.filter((p): p is Extract<PageAuditOutcome, { ok: true }> => p.ok);

  const byId = new Map<
    string,
    {
      title: string;
      applicableOnAnyPage: boolean;
      passedEverywhereApplicable: boolean;
      applicablePages: number;
      failedPages: number;
    }
  >();
  for (const page of okPages) {
    for (const check of page.agenticChecks) {
      const entry = byId.get(check.id) ?? {
        title: agenticCheckLabel(check.id, check.title),
        applicableOnAnyPage: false,
        passedEverywhereApplicable: true,
        applicablePages: 0,
        failedPages: 0,
      };
      if (check.applicable) {
        entry.applicableOnAnyPage = true;
        entry.applicablePages += 1;
        if (!check.passed) {
          entry.passedEverywhereApplicable = false;
          entry.failedPages += 1;
        }
      }
      byId.set(check.id, entry);
    }
  }

  const applicable = [...byId.values()].filter((v) => v.applicableOnAnyPage);
  const J = applicable.length;
  const passing = anyPageFailed ? [] : applicable.filter((v) => v.passedEverywhereApplicable);
  const K = passing.length;

  const status: ScorecardStatus = anyPageFailed || K === 0 ? 'Fail' : K === J ? 'Pass' : 'Partial';
  const names = applicable.map((v) => v.title);
  const notPassing = applicable.filter((v) => v.failedPages > 0);
  const failedDetail =
    anyPageFailed || notPassing.length === 0
      ? ''
      : ` Not passing: ${notPassing
          .map((v) => `${v.title} on ${v.failedPages} of ${v.applicablePages} page${v.applicablePages === 1 ? '' : 's'}`)
          .join('; ')}.`;
  const description =
    J === 0
      ? 'No Agentic Browsing checks were applicable on any successfully audited page.'
      : anyPageFailed
        ? `${K} of ${J} agent checks pass: ${names.join(', ')} — at least one page failed to audit, which fails every check by design.`
        : `${K} of ${J} agent checks pass: ${names.join(', ')}.${failedDetail}`;

  return {
    name: 'Agentic Browsing',
    value: String(K),
    maximum: String(J),
    status,
    description,
  };
}

export interface PublishableRun {
  iso: string;
  metrics: ScorecardMetric[];
  scope?: string;
  tools?: string[];
}

export interface ScorecardRunRecord extends PublishableRun {
  id: string;
  timestamp?: string;
  scope: string;
  tools: string[];
  entry: string;
  commentary: string;
  readingBudget?: ScorecardReadingBudget;
}

export interface PublishDecision {
  decision: 'open-pr' | 'no-op';
  reason: string;
}

export function parsePageCount(scope: string | undefined): number | undefined {
  if (!scope) return undefined;
  const match = scope.match(/^\s*(\d+)\b/);
  if (!match) return undefined;
  return Number(match[1]);
}

export interface AuditSetGuardInput {
  resolvedCount: number;
  previousCount: number | undefined;
  overridden: boolean;
  allowShrink: boolean;
}

export interface AuditSetGuardResult {
  ok: boolean;
  reason: string;
}

export function checkAuditSet(input: AuditSetGuardInput): AuditSetGuardResult {
  const { resolvedCount, previousCount, overridden, allowShrink } = input;

  if (resolvedCount === 0) {
    return { ok: false, reason: 'resolved audit set is empty — refusing to publish a Scorecard covering no pages' };
  }

  if (overridden) {
    return { ok: true, reason: `explicit --urls override of ${resolvedCount} URL(s) — shrink check skipped` };
  }

  if (previousCount === undefined) {
    return { ok: true, reason: `${resolvedCount} URL(s) resolved; no previous run page count to compare against` };
  }

  if (resolvedCount < previousCount) {
    if (allowShrink) {
      return {
        ok: true,
        reason: `${resolvedCount} URL(s) resolved, down from ${previousCount} — allowed by --allow-shrink`,
      };
    }
    return {
      ok: false,
      reason:
        `resolved audit set shrank: ${resolvedCount} URL(s) vs ${previousCount} in the previous published run. ` +
        'If pages were genuinely unpublished, re-run with --allow-shrink; otherwise the sitemap resolution is broken.',
    };
  }

  return { ok: true, reason: `${resolvedCount} URL(s) resolved (previous run: ${previousCount})` };
}

const PERFORMANCE_NOISE_THRESHOLD = 3;

function hasChanged(candidate: ScorecardMetric[], published: ScorecardMetric[]): string | undefined {
  for (const next of candidate) {
    const prev = published.find((m) => m.name === next.name);
    if (!prev) return `${next.name} is a new metric`;

    if (next.status !== prev.status) {
      return `${next.name} ${prev.status}→${next.status}`;
    }

    const prevValue = Number(prev.value);
    const nextValue = Number(next.value);
    if (Number.isNaN(prevValue) || Number.isNaN(nextValue)) continue;

    if (next.name === 'Performance') {
      const delta = Math.abs(nextValue - prevValue);
      if (delta >= PERFORMANCE_NOISE_THRESHOLD) return `Performance ${prev.value}→${next.value}`;
    } else if (nextValue !== prevValue) {
      return `${next.name} ${prev.value}/${prev.maximum}→${next.value}/${next.maximum}`;
    }
  }
  return undefined;
}

function hasMeasurementContextChanged(
  candidate: PublishableRun,
  published: PublishableRun,
): string | undefined {
  const prevPages = parsePageCount(published.scope);
  const nextPages = parsePageCount(candidate.scope);
  if (prevPages !== undefined && nextPages !== undefined && prevPages !== nextPages) {
    return `Coverage ${prevPages}→${nextPages} pages`;
  }

  const prevTools = published.tools;
  const nextTools = candidate.tools;
  if (prevTools && nextTools) {
    const norm = (tools: string[]) => [...tools].sort().join(', ');
    if (norm(prevTools) !== norm(nextTools)) {
      return `Tools ${norm(prevTools)}→${norm(nextTools)}`;
    }
  }

  return undefined;
}

const PRESENT_RELATIVE_WORDS = ['currently', 'latest', 'now', 'today', 'at present'];

const PRESENT_RELATIVE_PHRASES = ['current baseline', 'published baseline', 'existing baseline'];

const PRESENT_RELATIVE_PATTERN = new RegExp(
  `\\b(${[...PRESENT_RELATIVE_WORDS, ...PRESENT_RELATIVE_PHRASES]
    .map((w) => w.replace(/\s+/g, '\\s+'))
    .join('|')})\\b`,
  'i',
);

export interface CommentaryValidation {
  ok: boolean;
  matches: string[];
}

export function validateCommentary(text: string): CommentaryValidation {
  const matches = [...text.matchAll(new RegExp(PRESENT_RELATIVE_PATTERN, 'gi'))].map((m) => m[0].toLowerCase());
  return { ok: matches.length === 0, matches };
}

function daysBetween(fromIso: string, toIso: string): number {
  const from = new Date(`${fromIso}T00:00:00.000Z`).getTime();
  const to = new Date(`${toIso}T00:00:00.000Z`).getTime();
  return Math.round((to - from) / 86_400_000);
}

export function decidePublish(
  candidate: PublishableRun,
  published: PublishableRun | undefined,
  maxAgeDays: number,
  options: { everyNight?: boolean } = {},
): PublishDecision {
  if (!published) {
    return { decision: 'open-pr', reason: 'no published run exists yet' };
  }

  const changeReason = hasChanged(candidate.metrics, published.metrics);
  if (changeReason) {
    return { decision: 'open-pr', reason: changeReason };
  }

  const contextReason = hasMeasurementContextChanged(candidate, published);
  if (contextReason) {
    return { decision: 'open-pr', reason: contextReason };
  }

  const ageDays = daysBetween(published.iso, candidate.iso);
  if (ageDays > maxAgeDays) {
    return {
      decision: 'open-pr',
      reason: `unchanged, but published run is ${ageDays}d old (> ${maxAgeDays}d staleness threshold)`,
    };
  }

  if (options.everyNight === true) {
    return {
      decision: 'open-pr',
      reason: `unchanged, published ${ageDays}d ago; a scheduled run publishes every night`,
    };
  }

  return {
    decision: 'no-op',
    reason: `unchanged, published ${ageDays}d ago (<= ${maxAgeDays}d threshold)`,
  };
}
