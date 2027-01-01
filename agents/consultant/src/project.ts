import {
  AuditView,
  CATEGORIES,
  CHECK_ID,
  DECISION_CLASSES,
  METRIC_UNITS,
  ORIGIN,
  SEVERITIES,
  SITE_FACTS_MAX_ENTRIES,
  SITE_FACTS_MAX_TEXT,
  STATUSES,
  SiteFacts,
  type CheckView,
  type SiteFactsInput,
} from './tools.js';

type Unknown = Record<string, unknown>;

const isObject = (v: unknown): v is Unknown => typeof v === 'object' && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const isFinite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const oneOf = <T extends string>(values: readonly T[], v: unknown): v is T =>
  typeof v === 'string' && (values as readonly string[]).includes(v);

export function normaliseOrigin(input: string): string | null {
  const trimmed = input.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  const origin = url.origin.toLowerCase();
  return ORIGIN.test(origin) ? origin : null;
}

function projectCheck(raw: unknown): CheckView | null {
  if (!isObject(raw)) return null;
  const { id, category, severity, decisionClass, status, metric } = raw;
  if (typeof id !== 'string' || !CHECK_ID.test(id)) return null;
  if (!oneOf(CATEGORIES, category) || !oneOf(SEVERITIES, severity) || !oneOf(STATUSES, status)) return null;
  const view: CheckView = { id, category, severity, status };
  if (decisionClass !== undefined) {
    if (!oneOf(DECISION_CLASSES, decisionClass)) return null;
    view.decisionClass = decisionClass;
  }
  if (metric !== undefined) {
    if (!isObject(metric) || !isFinite(metric.value) || !oneOf(METRIC_UNITS, metric.unit)) return null;
    view.metric = { value: metric.value, unit: metric.unit };
    if (isFinite(metric.outOf)) view.metric.outOf = metric.outOf;
    if (isCount(metric.pages)) view.metric.pages = metric.pages;
  }
  return view;
}

export function projectReport(report: unknown, tier: 'fast' | 'deep', origin: string): AuditView {
  const doc: Unknown = isObject(report) ? report : {};
  const rawChecks = Array.isArray(doc.checks) ? doc.checks : [];
  const checks: CheckView[] = [];
  for (const raw of rawChecks) {
    const view = projectCheck(raw);
    if (view) checks.push(view);
  }

  const categories = (Array.isArray(doc.categories) ? doc.categories : []).flatMap((c) =>
    isObject(c) &&
    oneOf(CATEGORIES, c.category) &&
    isCount(c.passed) &&
    isCount(c.applicable) &&
    isCount(c.notApplicable) &&
    isCount(c.errors)
      ? [
          {
            category: c.category,
            passed: c.passed,
            failed: checks.filter((check) => check.category === c.category && check.status === 'fail').length,
            applicable: c.applicable,
            notApplicable: c.notApplicable,
            errors: c.errors,
          },
        ]
      : [],
  );

  const withStatus = (status: CheckView['status']) => checks.filter((c) => c.status === status).length;

  const view: AuditView = {
    status: 'complete',
    tier,
    origin,
    durationMs: isCount(doc.durationMs) ? doc.durationMs : 0,
    requests: isCount(doc.requests) ? doc.requests : 0,
    categories,
    totals: {
      checks: checks.length,
      passed: withStatus('pass'),
      failed: withStatus('fail'),
      notApplicable: withStatus('not-applicable'),
      errors: withStatus('error'),
    },
    checks,
    dropped: rawChecks.length - checks.length,
  };
  if (isCount(doc.browserPages)) view.browserPages = doc.browserPages;
  if (isObject(doc.integrity) && (doc.integrity.status === 'clean' || doc.integrity.status === 'degraded')) {
    view.integrity = doc.integrity.status;
  }
  if (isObject(doc.decisionClasses)) {
    const counts: Partial<Record<(typeof DECISION_CLASSES)[number], number>> = {};
    for (const key of DECISION_CLASSES) {
      const n = doc.decisionClasses[key];
      if (isCount(n)) counts[key] = n;
    }
    view.decisionClasses = counts;
  }
  return AuditView.parse(view);
}

function factText(v: unknown): string {
  if (typeof v !== 'string') return '';
  return v
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, SITE_FACTS_MAX_TEXT);
}

function factUrl(v: unknown): string | null {
  return typeof v === 'string' && v.length <= 300 && /^https:\/\/\S+$/.test(v) ? v : null;
}

function named(list: unknown): { name: string; url: string; summary: string }[] {
  return (Array.isArray(list) ? list : [])
    .flatMap((raw) => {
      if (!isObject(raw)) return [];
      const url = factUrl(raw.url);
      const name = factText(raw.name);
      return url && name ? [{ name, url, summary: factText(raw.summary) }] : [];
    })
    .slice(0, SITE_FACTS_MAX_ENTRIES);
}

export function projectSiteFacts(index: unknown, topic: SiteFactsInput['topic']): SiteFacts {
  const doc: Unknown = isObject(index) ? index : {};
  if (topic === 'overview') {
    const site: Unknown = isObject(doc.site) ? doc.site : {};
    const person: Unknown | null = isObject(site.person) ? site.person : null;
    return SiteFacts.parse({
      status: 'complete',
      topic,
      site: {
        name: factText(site.name),
        url: factUrl(site.url) ?? 'https://www.mattpyle.com/',
        description: factText(site.description),
        ...(person
          ? {
              person: {
                name: factText(person.name),
                jobTitle: factText(person.jobTitle),
                worksFor: factText(person.worksFor),
              },
            }
          : {}),
      },
      sections: named(site.sections),
      pages: named(site.pages),
    });
  }

  if (topic === 'agents') {
    return SiteFacts.parse({ status: 'complete', topic, entries: named(doc.agents) });
  }

  const rows = Array.isArray(doc[topic]) ? (doc[topic] as unknown[]) : [];
  const entries = rows.flatMap((raw) => {
    if (!isObject(raw)) return [];
    const title = factText(raw.title);
    const url = factUrl(raw.url);
    const date = typeof raw.date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(raw.date) ? raw.date.slice(0, 10) : null;
    if (!title || !url || !date) return [];
    const kind = factText(topic === 'projects' ? raw.status : topic === 'changelog' ? raw.type : undefined).slice(0, 40);
    return [
      {
        title,
        url,
        date,
        description: factText(raw.description),
        tags: (Array.isArray(raw.tags) ? raw.tags : [])
          .flatMap((t) => (typeof t === 'string' && t.length <= 40 ? [t] : []))
          .slice(0, 8),
        ...(kind ? { kind } : {}),
      },
    ];
  });
  return SiteFacts.parse({
    status: 'complete',
    topic,
    total: entries.length,
    entries: entries.slice(0, SITE_FACTS_MAX_ENTRIES),
  });
}
