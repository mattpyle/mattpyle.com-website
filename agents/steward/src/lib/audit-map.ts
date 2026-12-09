import type { Finding, Verdict } from './report.js';

export const FLOORS: Record<string, number> = {
  performance: 90,
  accessibility: 100,
  'best-practices': 100,
  seo: 100,
  'agentic-browsing': 100,
};

export interface AxeNode {
  html?: string;
  target?: string[];
  failureSummary?: string;
}
export interface AxeViolation {
  id: string;
  impact?: string | null;
  help?: string;
  description?: string;
  helpUrl?: string;
  nodes?: AxeNode[];
}

export function isExpectedDraftNonFinding(v: AxeViolation): boolean {
  const ogRules = new Set(['image-alt', 'meta-viewport']);
  if (!ogRules.has(v.id)) return false;
  const nodes = v.nodes ?? [];
  if (nodes.length === 0) return false;
  return nodes.every((n) => /og[:-]?image|\/og\/writing\//i.test(n.html ?? ''));
}

export function axeFindings(violations: AxeViolation[], file: string, url: string): Finding[] {
  return violations.filter((v) => !isExpectedDraftNonFinding(v)).map((v, i) => {
    const nodes = v.nodes ?? [];
    const targets = nodes
      .slice(0, 3)
      .map((n) => (n.target ?? []).join(' '))
      .filter(Boolean);
    return {
      id: `build_audit.axe.${v.id}.${i}`,
      pass: 'build_audit' as const,
      severity: 'block' as Verdict,
      message: `axe: ${v.help ?? v.id}${v.impact ? ` (${v.impact})` : ''} — ${nodes.length} element${nodes.length === 1 ? '' : 's'}`,
      file,
      excerpt: nodes[0]?.html?.slice(0, 300),
      evidence: [
        `rule: ${v.id}`,
        `url: ${url}`,
        targets.length ? `selectors: ${targets.join(' | ')}` : '',
        v.helpUrl ? `docs: ${v.helpUrl}` : '',
        nodes[0]?.failureSummary ? `why: ${nodes[0].failureSummary}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    };
  });
}

export interface LighthouseLike {
  lighthouseVersion?: string;
  runWarnings?: string[];
  categories?: Record<
    string,
    { title?: string; score?: number | null; auditRefs?: Array<{ id: string; weight?: number }> }
  >;
  audits?: Record<string, { score?: number | null; title?: string; scoreDisplayMode?: string }>;
}

export interface AuditMetrics {
  url: string;
  scores: Record<string, number>;
  failedAudits?: string[];
}

export function lighthouseMetrics(lhr: LighthouseLike, url: string): Omit<AuditMetrics, 'axeViolations' | 'axeFiltered'> {
  const scores: Record<string, number> = {};
  for (const [key, cat] of Object.entries(lhr.categories ?? {})) {
    if (typeof cat.score === 'number') scores[key] = Math.round(cat.score * 100);
  }

  const audits = lhr.audits ?? {};

  const failedAudits = Object.entries(audits)
    .filter(([, a]) => a?.score === 0)
    .map(([id]) => id)
    .sort();

  return { url, scores, failedAudits };
}

export interface AgenticCheck {
  id: string;
  title: string;
  applicable: boolean;
  passed: boolean;
  score?: number | null;
}

export function agenticChecks(lhr: LighthouseLike): AgenticCheck[] {
  const refs = lhr.categories?.['agentic-browsing']?.auditRefs ?? [];
  const audits = lhr.audits ?? {};
  return refs
    .filter((ref) => (ref.weight ?? 0) > 0)
    .map((ref) => {
      const audit = audits[ref.id];
      const score = audit?.score;
      const applicable = typeof score === 'number';
      return {
        id: ref.id,
        title: audit?.title ?? ref.id,
        applicable,
        passed: applicable && score === 1,
        score: applicable ? score : null,
      };
    });
}

export function isExpectedDraftSeoPenalty(lhr: LighthouseLike): boolean {
  return lhr.audits?.['is-crawlable']?.score === 0;
}

export function lighthouseFindings(
  scores: Record<string, number>,
  file: string,
  url: string,
  opts: { suppressSeo?: boolean } = {},
): Finding[] {
  const out: Finding[] = [];
  for (const [key, floor] of Object.entries(FLOORS)) {
    const score = scores[key];
    if (typeof score !== 'number' || score >= floor) continue;
    if (key === 'seo' && opts.suppressSeo) continue;
    out.push({
      id: `build_audit.lighthouse.${key}`,
      pass: 'build_audit',
      severity: 'flag',
      message: `Lighthouse ${key} scored ${score}, below the site floor of ${floor}.`,
      file,
      evidence: `url: ${url}\nscore: ${score}\nfloor: ${floor}`,
    });
  }
  return out;
}

export function overallVerdict(findings: Finding[]): Verdict {
  if (findings.some((f) => f.severity === 'block')) return 'block';
  if (findings.some((f) => f.severity === 'flag')) return 'flag';
  return 'pass';
}
