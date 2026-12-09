import { createRequire } from 'node:module';
import {
  excerpt,
  type CheckCategory,
  type CheckEvidence,
  type CheckMetric,
  type CheckResult,
  type CheckStatus,
  type DecisionClass,
  type Severity,
} from './result.js';
import { agenticChecks, type AgenticCheck, type AxeViolation, type LighthouseLike } from '../audit-map.js';

const CATEGORY: CheckCategory = 'rendered-experience';

export const DEFAULT_MAX_PAGES = 3;

export const DEFAULT_PAGE_TIMEOUT_MS = 90_000;

export const MIN_PAGE_BUDGET_MS = 20_000;

export const SCORE_FLOOR = 90;

interface AxisSpec {
  key: string;
  id: string;
  title: string;
  label: string;
  severity: Severity;
  decisionClass: DecisionClass;
}

const AXES: AxisSpec[] = [
  {
    key: 'agentic-browsing',
    id: 'lighthouse-agentic-browsing',
    title: "Every applicable Lighthouse Agentic Browsing check passes on the sampled pages",
    label: 'Agentic browsing',
    severity: 'high',
    decisionClass: 'emergingConvention',
  },
  {
    key: 'accessibility',
    id: 'lighthouse-accessibility',
    title: 'Lighthouse accessibility clears 90 on the sampled pages',
    label: 'Accessibility',
    severity: 'high',
    decisionClass: 'provenBlocker',
  },
  {
    key: 'seo',
    id: 'lighthouse-seo',
    title: 'Lighthouse SEO clears 90 on the sampled pages',
    label: 'SEO',
    severity: 'medium',
    decisionClass: 'bestPractice',
  },
  {
    key: 'performance',
    id: 'lighthouse-performance',
    title: 'Lighthouse performance clears 90 on the sampled pages',
    label: 'Performance',
    severity: 'medium',
    decisionClass: 'bestPractice',
  },
  {
    key: 'best-practices',
    id: 'lighthouse-best-practices',
    title: 'Lighthouse best-practices clears 90 on the sampled pages',
    label: 'Best practices',
    severity: 'low',
    decisionClass: 'bestPractice',
  },
];

export const AXIS_KEYS: readonly string[] = AXES.map((a) => a.key);

const AXE_CHECK = {
  id: 'axe-violations',
  title: 'axe-core finds no accessibility violations on the sampled pages',
  severity: 'high' as Severity,
  decisionClass: 'provenBlocker' as DecisionClass,
};

export interface ReducedViolation {
  id: string;
  impact: string | null;
  nodes: number;
}

export interface RenderedPageOutcome {
  url: string;
  scores: Record<string, number | null> | null;
  lighthouseVersion: string | null;
  lighthouseError: string | null;
  lighthouseWarning?: string | null;
  agenticChecks?: AgenticCheck[] | null;
  renderMs?: number | null;
  attempt?: number | null;
  violations: ReducedViolation[] | null;
  axeError: string | null;
  timedOut: boolean;
  blocked: BlockedRequests;
}

export interface SkippedPage {
  url: string;
  reason: string;
  robots: boolean;
}

export function loadTimeoutWarning(lhr: LighthouseLike): string | null {
  const found = (lhr.runWarnings ?? []).find((w) => typeof w === 'string' && /too slowly/i.test(w));
  return found ?? null;
}

export function reduceLighthouse(lhr: LighthouseLike): {
  scores: Record<string, number | null>;
  agenticChecks: AgenticCheck[];
  version: string;
  warning: string | null;
} {
  const scores: Record<string, number | null> = {};
  for (const key of AXIS_KEYS) {
    const score = lhr.categories?.[key]?.score;
    scores[key] = typeof score === 'number' ? Math.round(score * 100) : null;
  }
  return {
    scores,
    agenticChecks: agenticChecks(lhr),
    version: lhr.lighthouseVersion ?? 'unknown version',
    warning: loadTimeoutWarning(lhr),
  };
}

export function reduceViolations(violations: AxeViolation[]): ReducedViolation[] {
  return violations.map((v) => ({
    id: v.id,
    impact: v.impact ?? null,
    nodes: (v.nodes ?? []).length,
  }));
}

export function toolVersions(): { axe: string } {
  try {
    const require = createRequire(import.meta.url);
    const pkg = require('axe-core/package.json') as { version?: string };
    return { axe: pkg.version ?? 'unknown version' };
  } catch {
    return { axe: 'unknown version' };
  }
}

function check(
  spec: { id: string; title: string; severity: Severity; decisionClass: DecisionClass },
  status: CheckStatus,
  observed: string,
  evidence: CheckEvidence[] = [],
  fix?: string,
  metric?: CheckMetric,
): CheckResult {
  return {
    ...spec,
    category: CATEGORY,
    status,
    observed,
    evidence,
    ...(fix ? { fix } : {}),
    ...(metric ? { metric } : {}),
  };
}

export interface AssembleInput {
  pages: RenderedPageOutcome[];
  skipped: SkippedPage[];
  sampled: number;
  browserFailure: string | null;
  axeVersion: string;
}

export function assembleDeepChecks(input: AssembleInput): CheckResult[] {
  const { pages, skipped, sampled, browserFailure, axeVersion } = input;
  return [
    ...AXES.map((axis) =>
      axis.key === 'agentic-browsing'
        ? agenticCheck(axis, pages, skipped, browserFailure, sampled)
        : axisCheck(axis, pages, skipped, browserFailure, sampled),
    ),
    axeCheck(pages, skipped, browserFailure, sampled, axeVersion),
  ];
}

function noVerdict(
  spec: { id: string; title: string; severity: Severity; decisionClass: DecisionClass },
  skipped: SkippedPage[],
  browserFailure: string | null,
  sampled: number,
  fallback: { observed: string; evidence: CheckEvidence[] },
): CheckResult {
  if (browserFailure) {
    return check(
      spec,
      'error',
      `not measured — the browser did not produce a result: ${excerpt(browserFailure, 200)}`,
      [{ note: browserFailure }],
    );
  }
  if (sampled === 0) {
    return check(spec, 'not-applicable', 'no page was available to render — the fast tier found none to sample');
  }
  if (skipped.length > 0 && skipped.every((s) => s.robots)) {
    return check(
      spec,
      'not-applicable',
      'every sampled page is disallowed to this auditor by robots.txt',
      skipped.map((s) => ({ url: s.url, note: s.reason })),
    );
  }
  return check(spec, 'error', fallback.observed, [
    ...fallback.evidence,
    ...skipped.map((s) => ({ url: s.url, note: s.reason })),
  ]);
}

function nothingMeasured(pages: RenderedPageOutcome[], tool: string): string {
  if (pages.length > 0 && pages.every((r) => r.timedOut)) {
    return `not measured — every rendered page ran out of its slice of the time budget before ${tool} finished`;
  }
  return `not measured — ${tool} produced no result for any rendered page`;
}

function axisCheck(
  axis: AxisSpec,
  pages: RenderedPageOutcome[],
  skipped: SkippedPage[],
  browserFailure: string | null,
  sampled: number,
): CheckResult {
  const spec = { id: axis.id, title: axis.title, severity: axis.severity, decisionClass: axis.decisionClass };
  const metricOf = (value: number, count: number): CheckMetric => ({
    label: axis.label,
    value,
    unit: 'score',
    pages: count,
  });
  const scored = pages
    .filter((r) => r.scores)
    .map((r) => ({
      url: r.url,
      version: r.lighthouseVersion ?? 'unknown version',
      score: (r.scores as Record<string, number | null>)[axis.key] ?? null,
      warning: r.lighthouseWarning ?? null,
    }));

  const failedToRun = pages.filter((r) => !r.scores);
  if (scored.length === 0) {
    return noVerdict(spec, skipped, browserFailure, sampled, {
      observed: nothingMeasured(pages, 'Lighthouse'),
      evidence: failedToRun.map((r) => ({
        url: r.url,
        note: r.lighthouseError ?? 'Lighthouse produced no result',
      })),
    });
  }
  const evidence: CheckEvidence[] = [
    ...scored.map((s) => ({
      url: s.url,
      note:
        s.score === null
          ? `Lighthouse ${s.version} did not score the "${axis.key}" category for this page`
          : `Lighthouse ${s.version}: ${axis.key} ${s.score}`,
    })),
    ...scored
      .filter((s) => s.warning)
      .map((s) => ({ url: s.url, note: `Lighthouse warned: ${s.warning}` })),
    ...failedToRun.map((r) => ({ url: r.url, note: r.lighthouseError ?? 'Lighthouse produced no result' })),
    ...skipped.map((s) => ({ url: s.url, note: s.reason })),
  ];

  const withScores = scored.filter((s) => typeof s.score === 'number') as Array<{ url: string; score: number }>;
  if (withScores.length === 0) {
    return check(
      spec,
      'not-applicable',
      `Lighthouse ran but returned no "${axis.key}" score for any sampled page`,
      evidence,
    );
  }

  const worst = withScores.reduce((a, b) => (a.score <= b.score ? a : b));
  const listing = withScores.map((s) => `${new URL(s.url).pathname} ${s.score}`).join(', ');
  if (worst.score >= SCORE_FLOOR) {
    return check(
      spec,
      'pass',
      `${axis.key} ${worst.score} or better on all ${withScores.length} rendered page(s): ${listing}`,
      evidence,
      undefined,
      metricOf(worst.score, withScores.length),
    );
  }
  return check(
    spec,
    'fail',
    `${axis.key} scored ${worst.score} on ${new URL(worst.url).pathname}, below 90 ` +
      `(${withScores.length} page(s) rendered: ${listing})`,
    evidence,
    axisFix(axis.key),
    metricOf(worst.score, withScores.length),
  );
}

function agenticCheck(
  axis: AxisSpec,
  pages: RenderedPageOutcome[],
  skipped: SkippedPage[],
  browserFailure: string | null,
  sampled: number,
): CheckResult {
  const spec = { id: axis.id, title: axis.title, severity: axis.severity, decisionClass: axis.decisionClass };
  const ran = pages.filter((r) => r.scores);
  const failedToRun = pages.filter((r) => !r.scores);
  if (ran.length === 0) {
    return noVerdict(spec, skipped, browserFailure, sampled, {
      observed: nothingMeasured(pages, 'Lighthouse'),
      evidence: failedToRun.map((r) => ({
        url: r.url,
        note: r.lighthouseError ?? 'Lighthouse produced no result',
      })),
    });
  }

  const graded = ran.map((r) => {
    const version = r.lighthouseVersion ?? 'unknown version';
    const checks = r.agenticChecks ?? null;
    const applicable = (checks ?? []).filter((c) => c.applicable);
    const failing = applicable.filter((c) => !c.passed);
    return { url: r.url, version, checks, applicable: applicable.length, passed: applicable.length - failing.length, failing };
  });

  const noteFor = (g: (typeof graded)[number]): string => {
    if (g.checks === null) return `Lighthouse ${g.version}: no Agentic Browsing sub-audits were recorded for this page`;
    if (g.checks.length === 0) return `Lighthouse ${g.version} did not report the "agentic-browsing" category for this page`;
    if (g.applicable === 0) return `Lighthouse ${g.version}: agentic-browsing has 0 applicable checks on this page`;
    const failing = g.failing.length > 0 ? ` — failing: ${g.failing.map((c) => c.title).join('; ')}` : '';
    return `Lighthouse ${g.version}: agentic-browsing ${g.passed}/${g.applicable} checks passed${failing}`;
  };
  const evidence: CheckEvidence[] = [
    ...graded.map((g) => ({ url: g.url, note: noteFor(g) })),
    ...failedToRun.map((r) => ({ url: r.url, note: r.lighthouseError ?? 'Lighthouse produced no result' })),
    ...skipped.map((s) => ({ url: s.url, note: s.reason })),
  ];

  const scored = graded.filter((g) => g.applicable > 0);
  if (scored.length === 0) {
    const anyCategory = graded.some((g) => g.checks !== null && g.checks.length > 0);
    return check(
      spec,
      'not-applicable',
      anyCategory
        ? `Lighthouse ran but no "agentic-browsing" check applied to any sampled page`
        : `Lighthouse ran but returned no "agentic-browsing" checks for any sampled page`,
      evidence,
    );
  }

  const path = (url: string) => new URL(url).pathname;
  const unscored = graded.filter((g) => g.applicable === 0);
  const unscoredNote =
    unscored.length > 0 ? `; no applicable checks on ${unscored.map((g) => path(g.url)).join(', ')}` : '';
  const listing = scored.map((g) => `${path(g.url)} ${g.passed}/${g.applicable}`).join(', ');
  const worst = scored.reduce((a, b) => {
    const ra = a.passed / a.applicable;
    const rb = b.passed / b.applicable;
    return rb < ra || (rb === ra && b.failing.length > a.failing.length) ? b : a;
  });
  const metric: CheckMetric = {
    label: axis.label,
    value: worst.passed,
    unit: 'ratio',
    outOf: worst.applicable,
    pages: scored.length,
  };

  const failingPages = scored.filter((g) => g.failing.length > 0);
  if (failingPages.length === 0) {
    return check(
      spec,
      'pass',
      `every applicable agentic-browsing check passed on all ${scored.length} scored page(s): ${listing}${unscoredNote}`,
      evidence,
      undefined,
      metric,
    );
  }
  const failures = failingPages
    .map((g) => `${path(g.url)} ${g.passed}/${g.applicable} (failing: ${g.failing.map((c) => c.title).join('; ')})`)
    .join(', ');
  const failingTitles = [...new Set(failingPages.flatMap((g) => g.failing.map((c) => c.title)))];
  return check(
    spec,
    'fail',
    `agentic-browsing checks failed on ${failingPages.length} of ${scored.length} scored page(s): ${failures}${unscoredNote}`,
    evidence,
    agenticFix(failingTitles),
    metric,
  );
}

function agenticFix(failing: string[]): string {
  return (
    "Lighthouse's Agentic Browsing category is a set of pass/fail checks, not a weighted score: " +
    'it checks that the page exposes a usable accessibility tree, that the layout does not shift ' +
    'under an agent mid-read, that llms.txt is there, and that any WebMCP tools have valid schemas. ' +
    `The failing ${failing.length === 1 ? 'check is' : 'checks are'} ${failing.map((t) => `"${t}"`).join(', ')}; ` +
    'run Lighthouse against the page yourself for the details behind each one.'
  );
}

function axisFix(key: string): string {
  const shared =
    'Run Lighthouse against the page yourself for the audit list behind the score — the number is ' +
    'the summary, the failing audits are the work.';
  switch (key) {
    case 'accessibility':
      return (
        'An agent reads the page through the accessibility tree, so this score is not only about ' +
        'assistive technology: unlabelled controls, missing alt text and unnamed landmarks are ' +
        `missing information for every non-visual reader, human or not. ${shared}`
      );
    case 'seo':
      return (
        'The SEO audits cover the machine-readable basics an agent depends on too — a title, a ' +
        'meta description, crawlable links, a valid canonical, and not being blocked from ' +
        `indexing. ${shared}`
      );
    case 'performance':
      return (
        'A slow page is a page an agent may abandon: most fetchers hold a hard timeout in the ' +
        'single-digit seconds, and a page that renders its content client-side after that is a ' +
        `blank page to them. ${shared}`
      );
    default:
      return `${shared} Best-practices covers console errors, deprecated APIs and insecure requests.`;
  }
}

function axeCheck(
  pages: RenderedPageOutcome[],
  skipped: SkippedPage[],
  browserFailure: string | null,
  sampled: number,
  axeVersion: string,
): CheckResult {
  const ran = pages.filter((r) => r.violations !== null);
  if (ran.length === 0) {
    return noVerdict(AXE_CHECK, skipped, browserFailure, sampled, {
      observed: nothingMeasured(pages, 'axe'),
      evidence: pages.map((r) => ({ url: r.url, note: r.axeError ?? 'axe produced no result' })),
    });
  }

  const evidence: CheckEvidence[] = [
    ...ran.map((r) => {
      const violations = r.violations as ReducedViolation[];
      const rules = violations
        .map((v) => `${v.id}${v.impact ? ` (${v.impact})` : ''} × ${v.nodes}`)
        .join(', ');
      return {
        url: r.url,
        note: `axe-core ${axeVersion}: ${violations.length} violation(s)${rules ? ` — ${rules}` : ''}`,
      };
    }),
    ...pages
      .filter((r) => r.violations === null)
      .map((r) => ({ url: r.url, note: r.axeError ?? 'axe produced no result' })),
    ...skipped.map((s) => ({ url: s.url, note: s.reason })),
  ];

  const total = ran.reduce((n, r) => n + (r.violations as ReducedViolation[]).length, 0);
  const metric: CheckMetric = {
    label: 'axe violations',
    value: total,
    unit: 'count',
    pages: ran.length,
  };
  if (total === 0) {
    return check(
      AXE_CHECK,
      'pass',
      `axe-core ${axeVersion} found no violations on ${ran.length} rendered page(s)`,
      evidence,
      undefined,
      metric,
    );
  }
  const pagesWith = ran.filter((r) => (r.violations as ReducedViolation[]).length > 0).length;
  return check(
    AXE_CHECK,
    'fail',
    `axe-core ${axeVersion} found ${total} violation(s) on ${pagesWith} of ${ran.length} rendered page(s)`,
    evidence,
    'Each violation names the rule and the elements that broke it; the rule ids in the evidence ' +
      "link to axe-core's own explanation of what to change. These are the automatable subset of " +
      'WCAG, so a clean run is a floor rather than a pass mark — but a violation here is a fact ' +
      'about the page, not a judgement call, and an agent reading the page through the ' +
      'accessibility tree hits the same missing names and labels a screen reader does.',
    metric,
  );
}


export function capNote(available: number, sampled: number): string | null {
  if (available <= sampled) return null;
  return (
    `Deep tier: ${available} page(s) were available to sample and the first ` +
    `${sampled} were rendered (the cap).`
  );
}

function pageLabel(url: string, outcome: RenderedPageOutcome | undefined): string {
  const path = new URL(url).pathname;
  if (typeof outcome?.renderMs !== 'number') return path;
  const attempt = typeof outcome.attempt === 'number' && outcome.attempt > 1 ? ` (attempt ${outcome.attempt})` : '';
  return `${path}: ${Math.round(outcome.renderMs / 1000)} s${attempt}`;
}

export function coverageNotes(input: {
  sample: string[];
  rendered: number;
  skipped: SkippedPage[];
  pages?: RenderedPageOutcome[];
}): string[] {
  const notes: string[] = [];
  if (input.sample.length > 0) {
    const byUrl = new Map((input.pages ?? []).map((p) => [p.url, p]));
    notes.push(
      `Deep tier: rendered ${input.rendered} of ${input.sample.length} sampled page(s) — ` +
        `${input.sample.map((u) => pageLabel(u, byUrl.get(u))).join(', ')}.`,
    );
  }
  for (const s of input.skipped) {
    notes.push(`Deep tier: ${s.url} was not rendered — ${s.reason}`);
  }
  return notes;
}

export const MAX_BLOCKED_LISTED = 10;

export interface BlockedRequests {
  listed: Array<{ url: string; reason: string }>;
  total: number;
}

export function blockedNotes(blocked: BlockedRequests): string[] {
  if (blocked.total === 0) return [];
  const listed = blocked.listed.slice(0, MAX_BLOCKED_LISTED);
  const lines = listed.map((b) => `Deep tier: the browser was refused ${b.url} — ${b.reason}`);
  if (blocked.total > listed.length) {
    lines.push(
      `Deep tier: ${blocked.total - listed.length} further request(s) from the rendered ` +
        'pages were refused by the address guard and are not listed individually.',
    );
  }
  return lines;
}

export function mergeBlocked(pages: Array<{ blocked: BlockedRequests }>): BlockedRequests {
  return {
    listed: pages.flatMap((p) => p.blocked.listed).slice(0, MAX_BLOCKED_LISTED),
    total: pages.reduce((n, p) => n + p.blocked.total, 0),
  };
}
