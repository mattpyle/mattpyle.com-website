import { z } from 'zod';

export const GET_AUDIT_OUTPUT_SHAPE = z.looseObject({
  view: z
    .literal('summary')
    .optional()
    .describe('Present on the summary view only. The status and report views are the documents.'),
  markdown: z
    .string()
    .optional()
    .describe('summary view: the report as markdown, the same text as the text content.'),

  workflowId: z.string().optional().describe('status view: the ID this audit was started under.'),
  url: z.string().optional().describe('status view: exactly what the caller asked to audit.'),
  tier: z.string().optional().describe('status view: fast or deep.'),
  execution: z
    .string()
    .optional()
    .describe("status view: Temporal's own answer — RUNNING, COMPLETED, FAILED, TIMED_OUT."),
  phase: z.string().optional().describe("status view: the workflow's account of itself."),
  note: z.string().optional().describe('status view: one line saying what is happening right now.'),
  done: z
    .boolean()
    .optional()
    .describe(
      'status view: the run ended, either way. Terminal, not successful — poll until this is true.',
    ),
  succeeded: z
    .boolean()
    .optional()
    .describe('status view: whether the ended run produced a report. Meaningless while done is false.'),
  reportUri: z.string().optional().describe('status view: steward://audit/<workflowId>/report.'),
  summaryUri: z.string().optional().describe('status view: steward://audit/<workflowId>/summary.'),
  progress: z
    .looseObject({
      phase: z.string().describe('fetching, rendering, assembling, complete or failed.'),
      steps: z
        .array(
          z.looseObject({
            id: z.string(),
            kind: z.string(),
            label: z.string(),
            state: z.string(),
          }),
        )
        .describe('The durable work: the fetch pass, each rendered page, assembly.'),
      checks: z
        .array(z.looseObject({ id: z.string(), title: z.string(), status: z.string() }))
        .describe("The audit's own verdicts, filling in as they are decided."),
    })
    .optional()
    .describe(
      'status view: an OBJECT with phase, steps and checks — not a list. Absent when the run ' +
        'could not be queried.',
    ),
  error: z
    .string()
    .optional()
    .describe('status view: why a finished run has no report. Absent otherwise.'),

  schemaVersion: z.number().optional().describe('report view: the audit document schema version.'),
  tool: z
    .looseObject({ name: z.string(), version: z.string() })
    .optional()
    .describe('report view: what ran the audit.'),
  target: z
    .looseObject({ input: z.string(), origin: z.string() })
    .optional()
    .describe('report view: what was audited.'),
  durationMs: z.number().optional().describe('report view: how long the audit took.'),
  requests: z
    .number()
    .optional()
    .describe('report view: how many HTTP requests the audit made at the target.'),
  browserPages: z.number().optional().describe('report view: pages rendered in a real browser.'),
  categories: z
    .array(z.looseObject({ category: z.string() }))
    .optional()
    .describe('report view: per-category pass/fail counts. There is deliberately no composite score.'),
  decisionClasses: z
    .looseObject({})
    .optional()
    .describe('report view: how many findings carry each decision class.'),
  checks: z
    .array(
      z.looseObject({
        id: z.string(),
        title: z.string(),
        category: z.string(),
        severity: z.string(),
        status: z.string().describe('pass, fail, not-applicable or error.'),
        observed: z.string(),
      }),
    )
    .optional()
    .describe('report view: every check, with its verdict, its evidence, and a fix where it failed.'),
  notes: z
    .array(z.string())
    .optional()
    .describe('report view: what the audit could not do, in its own words.'),

  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  integrity: z
    .looseObject({ status: z.string().describe('clean or degraded.'), reason: z.string().optional() })
    .optional()
    .describe('Whether the run produced a whole document.'),
});
