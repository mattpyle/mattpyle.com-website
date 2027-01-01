import type { AuditView, ReportInput, ReportResult, SitePlan } from './tools.js';

export const MAX_FIXES = 5;
export const MAX_LINE = 400;

export interface Report {
  text: string;
  plans: SitePlan[];
}

const lineOf = (text: string): string => {
  const line = text.replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
  return line.length > MAX_LINE ? `${line.slice(0, MAX_LINE - 1).trimEnd()}…` : line;
};

const siteKey = (site: string): string => site.trim().toLowerCase().replace(/\/+$/, '');

const failedIn = (audit: AuditView) => audit.checks.filter((check) => check.status === 'fail');

function planFor(audit: AuditView, wanted: ReportInput['plans'][number]['fixes']): SitePlan {
  const failed = new Map(failedIn(audit).map((check) => [check.id, check]));
  const fixes: SitePlan['fixes'] = [];
  for (const { check, fix, why } of wanted) {
    const found = failed.get(check.trim());
    const line = lineOf(fix);
    if (!found || !line || fixes.length === MAX_FIXES) continue;
    failed.delete(found.id);
    fixes.push({ check: found.id, severity: found.severity, category: found.category, fix: line, why: lineOf(why) });
  }
  return { site: audit.origin, audit: audit.tier, fixes };
}

const numbered = ({ fixes }: SitePlan): string =>
  fixes
    .map(({ check, severity, fix, why }, i) => `${i + 1}. **${fix.replace(/\.$/, '')}** (\`${check}\`, ${severity}). ${why}`.trimEnd())
    .join('\n');

function textOf(summary: string, plans: SitePlan[]): string {
  const withFixes = plans.filter((plan) => plan.fixes.length > 0);
  const lists = withFixes.map((plan) => (plans.length > 1 ? `**Plan for ${plan.site}**\n\n${numbered(plan)}` : numbered(plan)));
  return [summary.trim(), ...lists].filter(Boolean).join('\n\n');
}

export function reportFrom(input: ReportInput, audits: readonly AuditView[]): Report | Extract<ReportResult, { status: 'refused' }> {
  const latest = new Map(audits.map((audit) => [siteKey(audit.origin), audit]));
  const unplanned = new Map(latest);
  const plans: SitePlan[] = [];
  for (const { site, fixes } of input.plans) {
    const key = siteKey(site);
    const audit = unplanned.get(key);
    if (!audit) continue;
    const plan = planFor(audit, fixes);
    if (plan.fixes.length === 0) continue;
    unplanned.delete(key);
    plans.push(plan);
  }
  if (plans.length === 0 && input.plans.some((plan) => plan.fixes.length > 0)) {
    return {
      status: 'refused',
      reason: audits.length === 0 ? 'no_audit_this_turn' : 'no_failed_check_named',
      failedChecks: [...latest.values()].map((audit) => ({ site: audit.origin, checks: failedIn(audit).map((check) => check.id) })),
    };
  }
  for (const audit of unplanned.values()) {
    if (failedIn(audit).length === 0) plans.push({ site: audit.origin, audit: audit.tier, fixes: [] });
  }
  const text = textOf(input.summary, plans);
  return text ? { text, plans } : { status: 'refused', reason: 'no_summary', failedChecks: [] };
}
