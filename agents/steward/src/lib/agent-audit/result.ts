export const SCHEMA_VERSION = 2;

export type CheckStatus = 'pass' | 'fail' | 'not-applicable' | 'error';

export const CATEGORIES = [
  'crawlability',
  'discovery',
  'content-access',
  'rendered-experience',
] as const;
export type CheckCategory = (typeof CATEGORIES)[number];

export type Severity = 'high' | 'medium' | 'low';

export const DECISION_CLASSES = ['provenBlocker', 'bestPractice', 'conditional', 'emergingConvention'] as const;
export type DecisionClass = (typeof DECISION_CLASSES)[number];

export const CATEGORY_LABEL: Record<string, string> = {
  crawlability: 'Crawlability',
  discovery: 'Discovery',
  'content-access': 'Content access',
  'rendered-experience': 'Rendered experience',
};

export const DECISION_CLASS_LABEL: Record<string, string> = {
  provenBlocker: 'Proven blocker',
  bestPractice: 'Best practice',
  conditional: 'Conditional',
  emergingConvention: 'Emerging convention',
};

export interface CheckEvidence {
  url?: string;
  status?: number;
  headers?: Record<string, string>;
  excerpt?: string;
  note?: string;
}

export interface CheckMetric {
  label: string;
  value: number;
  unit: 'score' | 'count' | 'ratio';
  outOf?: number;
  pages?: number;
}

export interface CheckResult {
  id: string;
  title: string;
  category: CheckCategory;
  severity: Severity;
  decisionClass?: DecisionClass;
  status: CheckStatus;
  observed: string;
  fix?: string;
  metric?: CheckMetric;
  evidence: CheckEvidence[];
}

export interface ReportIntegrity {
  status: 'clean' | 'degraded';
  reason?: string;
}

export type DecisionClassCounts = Record<DecisionClass, number>;

export interface CategoryCount {
  category: CheckCategory;
  passed: number;
  applicable: number;
  notApplicable: number;
  errors: number;
}

export interface AuditResult {
  schemaVersion: number;
  tool: {
    name: string;
    version: string;
    userAgent?: string;
    path?: 'standalone' | 'standalone-shared' | 'function';
  };
  target: {
    input: string;
    origin: string;
  };
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  requests: number;
  browserPages?: number;
  integrity?: ReportIntegrity;
  categories: CategoryCount[];
  decisionClasses?: DecisionClassCounts;
  checks: CheckResult[];
  notes: string[];
}

export function countByCategory(checks: CheckResult[]): CategoryCount[] {
  return CATEGORIES.map((category) => {
    const mine = checks.filter((c) => c.category === category);
    return {
      category,
      passed: mine.filter((c) => c.status === 'pass').length,
      applicable: mine.filter((c) => c.status === 'pass' || c.status === 'fail').length,
      notApplicable: mine.filter((c) => c.status === 'not-applicable').length,
      errors: mine.filter((c) => c.status === 'error').length,
    };
  });
}

export function countByDecisionClass(checks: CheckResult[]): DecisionClassCounts {
  const counts = Object.fromEntries(DECISION_CLASSES.map((c) => [c, 0])) as DecisionClassCounts;
  for (const check of checks) {
    if (check.status === 'fail' && check.decisionClass) counts[check.decisionClass] += 1;
  }
  return counts;
}

const SEVERITY_ORDER: Record<Severity, number> = { high: 0, medium: 1, low: 2 };

export function rankedFixes(checks: CheckResult[]): CheckResult[] {
  const declared = new Map(checks.map((c, i) => [c.id, i]));
  return checks
    .filter((c) => c.status === 'fail')
    .sort(
      (a, b) =>
        SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
        (declared.get(a.id) ?? 0) - (declared.get(b.id) ?? 0),
    );
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

export function stripControlChars(text: string): string {
  return text.replace(CONTROL_CHARS, '');
}

export function excerpt(text: string, max = 240): string {
  const flat = stripControlChars(text.replace(/\s+/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`;
}

export const HEADER_EXCERPT_MAX = 200;

export function evidenceHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    out[name.toLowerCase()] = excerpt(value, HEADER_EXCERPT_MAX);
  }
  return out;
}
