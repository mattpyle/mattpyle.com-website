import { z } from 'zod';

export const CATEGORIES = ['crawlability', 'discovery', 'content-access', 'rendered-experience'] as const;
export const SEVERITIES = ['high', 'medium', 'low'] as const;
export const STATUSES = ['pass', 'fail', 'not-applicable', 'error'] as const;
export const DECISION_CLASSES = ['provenBlocker', 'bestPractice', 'conditional', 'emergingConvention'] as const;
export const METRIC_UNITS = ['score', 'count', 'ratio'] as const;

export const CHECK_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const ORIGIN = /^https?:\/\/[a-z0-9.-]{1,253}(:\d{1,5})?$/;

const count = z.number().int().nonnegative();

export const CheckView = z.object({
  id: z.string().regex(CHECK_ID),
  category: z.enum(CATEGORIES),
  severity: z.enum(SEVERITIES),
  decisionClass: z.enum(DECISION_CLASSES).optional(),
  status: z.enum(STATUSES),
  metric: z
    .object({
      value: z.number(),
      unit: z.enum(METRIC_UNITS),
      outOf: z.number().optional(),
      pages: count.optional(),
    })
    .optional(),
});
export type CheckView = z.infer<typeof CheckView>;

export const AuditView = z.object({
  status: z.literal('complete'),
  tier: z.enum(['fast', 'deep']),
  origin: z.string().regex(ORIGIN),
  durationMs: count,
  requests: count,
  browserPages: count.optional(),
  integrity: z.enum(['clean', 'degraded']).optional(),
  categories: z.array(
    z.object({
      category: z.enum(CATEGORIES),
      passed: count,
      failed: count.optional(),
      applicable: count,
      notApplicable: count,
      errors: count,
    }),
  ),
  totals: z.object({ checks: count, passed: count, failed: count, notApplicable: count, errors: count }).optional(),
  decisionClasses: z.partialRecord(z.enum(DECISION_CLASSES), count).optional(),
  checks: z.array(CheckView),
  dropped: count,
});
export type AuditView = z.infer<typeof AuditView>;

export const REFUSAL_REASONS = [
  'invalid_url',
  'rate_limited',
  'error',
  'deep_audit_failed',
  'cap:tool_calls',
  'cap:deep_audits',
  'cap:fast_audits',
  'session_ended',
] as const;
export const Refusal = z.object({
  status: z.literal('refused'),
  reason: z.enum(REFUSAL_REASONS),
});
export type Refusal = z.infer<typeof Refusal>;

export const ToolResult = z.union([AuditView, Refusal]);
export type ToolResult = z.infer<typeof ToolResult>;

export const UrlInput = z.object({
  url: z
    .string()
    .min(1)
    .max(300)
    .describe('The site to audit, such as https://example.com or example.com. A path names one extra page, measured in the reading-budget-page row.'),
});
export type UrlInput = z.infer<typeof UrlInput>;

export const ReportInput = z.object({
  summary: z
    .string()
    .describe('Everything you want to tell the caller except the numbered fixes, in short, plain prose. The caller reads it first.'),
  plans: z
    .array(
      z.object({
        site: z.string().describe('The origin in the audit result, such as https://example.com.'),
        fixes: z
          .array(
            z.object({
              check: z.string().describe('The id of a failed check in that audit result.'),
              fix: z.string().describe('What to do, as one sentence that starts with a verb.'),
              why: z.string().describe('Why it matters to an agent, as one sentence.'),
            }),
          )
          .describe('The two to five fixes that matter most, most important first. Fewer when fewer checks failed.'),
      }),
    )
    .describe('One plan for each site you audited in this turn.'),
});
export type ReportInput = z.infer<typeof ReportInput>;

export const ReportResult = z.union([
  z.object({ status: z.literal('sent') }),
  z.object({
    status: z.literal('refused'),
    reason: z.enum(['no_audit_this_turn', 'no_failed_check_named', 'no_summary', 'call_it_alone']),
    failedChecks: z.array(z.object({ site: z.string(), checks: z.array(z.string()) })),
  }),
]);
export type ReportResult = z.infer<typeof ReportResult>;

export interface SitePlan {
  site: string;
  audit: AuditView['tier'];
  fixes: { check: string; severity: CheckView['severity']; category: CheckView['category']; fix: string; why: string }[];
}

export const SITE_TOPICS = ['overview', 'writing', 'projects', 'changelog', 'agents'] as const;
export const SITE_FACTS_MAX_ENTRIES = 12;
export const SITE_FACTS_MAX_TEXT = 400;

const factText = z.string().max(SITE_FACTS_MAX_TEXT);
const factUrl = z.string().max(300).regex(/^https:\/\/\S+$/);
const Named = z.object({ name: factText, url: factUrl, summary: factText });

export const SiteOverview = z.object({
  status: z.literal('complete'),
  topic: z.literal('overview'),
  site: z.object({
    name: factText,
    url: factUrl,
    description: factText,
    person: z.object({ name: factText, jobTitle: factText, worksFor: factText }).optional(),
  }),
  sections: z.array(Named).max(SITE_FACTS_MAX_ENTRIES),
  pages: z.array(Named).max(SITE_FACTS_MAX_ENTRIES),
});

export const SiteList = z.object({
  status: z.literal('complete'),
  topic: z.enum(['writing', 'projects', 'changelog']),
  total: count,
  entries: z
    .array(
      z.object({
        title: factText,
        url: factUrl,
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        description: factText,
        tags: z.array(z.string().max(40)).max(8),
        kind: z.string().max(40).optional(),
      }),
    )
    .max(SITE_FACTS_MAX_ENTRIES),
});

export const SiteAgents = z.object({
  status: z.literal('complete'),
  topic: z.literal('agents'),
  entries: z.array(Named).max(SITE_FACTS_MAX_ENTRIES),
});

export const SiteFacts = z.union([SiteOverview, SiteList, SiteAgents]);
export type SiteFacts = z.infer<typeof SiteFacts>;
export const SiteFactsResult = z.union([SiteOverview, SiteList, SiteAgents, Refusal]);
export type SiteFactsResult = z.infer<typeof SiteFactsResult>;

export const SiteFactsInput = z.object({
  topic: z
    .enum(SITE_TOPICS)
    .describe(
      'overview: who the site belongs to, its sections and pages. writing, projects or changelog: the newest entries of that kind. agents: every way an AI agent can read or use the site, each with its address.',
    ),
});
export type SiteFactsInput = z.infer<typeof SiteFactsInput>;

export function refused(reason: Refusal['reason']): Refusal {
  return { status: 'refused', reason };
}
