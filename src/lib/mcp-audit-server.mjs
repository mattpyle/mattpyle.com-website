import { McpServer, SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { isAuditTaskId } from './audit-task-id.mjs';

export const MODERN_PROTOCOL_VERSION = '2026-07-28';

export const SERVED_PROTOCOL_VERSIONS = Object.freeze([MODERN_PROTOCOL_VERSION, ...SUPPORTED_PROTOCOL_VERSIONS]);

export const MCP_HANDLER_OPTIONS = Object.freeze({ responseMode: 'auto' });

export const SERVER_NAME = 'steward-audit';

export const TOOL_NAME = 'audit_site';

export const DEEP_TOOL_NAME = 'deep_audit';
export const GET_AUDIT_TOOL_NAME = 'get_audit';

export const MCP_TOOL_NAMES = Object.freeze([TOOL_NAME, DEEP_TOOL_NAME, GET_AUDIT_TOOL_NAME]);

export const STATUS_POLL_SECONDS = 5;

export const IDEMPOTENCY_KEY_SCHEMA = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/);

export const IDEMPOTENCY_KEY_BINDING_DAYS = 30;

/**
 * @param {unknown} body
 * @returns {{ url: string, key?: string } | null}
 */
export function deepCallFrom(body) {
  if (tierFor(body) !== 'deep') return null;
  const args = body.params?.arguments;
  if (typeof args?.url !== 'string' || args.url === '') return null;
  if (args.idempotencyKey === undefined) return { url: args.url };
  const key = IDEMPOTENCY_KEY_SCHEMA.safeParse(args.idempotencyKey);
  return key.success ? { url: args.url, key: key.data } : null;
}

/**
 * @param {unknown} body
 * @returns {'fast' | 'deep' | 'read' | null}
 */
export function tierFor(body) {
  if (!body || typeof body !== 'object') return null;
  if (body.method !== 'tools/call') return null;
  const name = body.params?.name;
  if (name === DEEP_TOOL_NAME) return 'deep';
  if (name === GET_AUDIT_TOOL_NAME) return isAuditTaskId(body.params?.arguments?.workflowId) ? 'read' : null;
  return 'fast';
}

const AUDIT_OUTPUT_SHAPE = {
  schemaVersion: z.number().describe('The audit document schema version.'),
  tool: z.looseObject({ name: z.string(), version: z.string() }),
  target: z.looseObject({ input: z.string(), origin: z.string() }),
  startedAt: z.string(),
  finishedAt: z.string(),
  durationMs: z.number(),
  requests: z.number().describe('How many HTTP requests the audit made at the target.'),
  categories: z
    .array(z.looseObject({ category: z.string() }))
    .describe('Per-category pass/fail counts. There is deliberately no composite score.'),
  decisionClasses: z
    .looseObject({})
    .optional()
    .describe(
      'How many findings carry each decision class: provenBlocker, bestPractice, conditional, ' +
        'emergingConvention. A property of the checks that failed, not of the site, and a ' +
        'separate axis from severity. Absent on a report written before the field existed.',
    ),
  checks: z
    .array(
      z.looseObject({
        id: z.string(),
        title: z.string(),
        category: z.string(),
        severity: z.string(),
        decisionClass: z
          .string()
          .optional()
          .describe(
            'How settled the subject of this check is: provenBlocker, bestPractice, conditional or ' +
              'emergingConvention. Absent means unknown, never a default.',
          ),
        status: z.string().describe('pass, fail, not-applicable or error.'),
        observed: z.string(),
      }),
    )
    .describe('Every check, with its verdict, its evidence, and a fix where it failed.'),
  notes: z.array(z.string()).describe('What the audit could not do, in its own words.'),
};

export const GET_AUDIT_OUTPUT_SHAPE = z.looseObject({
  view: z
    .literal('summary')
    .optional()
    .describe('Present on the summary view only. The status and report views are the documents.'),
  markdown: z.string().optional().describe('summary view: the report as markdown, the same text as the text content.'),

  workflowId: z.string().optional().describe('status view: the ID this audit was started under.'),
  url: z.string().optional().describe('status view: exactly what the caller asked to audit.'),
  tier: z.string().optional().describe('status view: always "deep" on this endpoint.'),
  execution: z
    .string()
    .optional()
    .describe("status view: Temporal's own answer — RUNNING, COMPLETED, FAILED, TIMED_OUT."),
  phase: z.string().optional().describe("status view: the workflow's account of itself."),
  note: z.string().optional().describe('status view: one line saying what is happening right now.'),
  done: z
    .boolean()
    .optional()
    .describe('status view: the run ended, either way. Terminal, not successful — poll until this is true.'),
  pollAfterSeconds: z
    .number()
    .optional()
    .describe('status view: seconds to wait before reading status again. Present only while done is false.'),
  succeeded: z
    .boolean()
    .optional()
    .describe('status view: whether the ended run produced a report. Meaningless while done is false.'),
  queued: z
    .boolean()
    .optional()
    .describe('status view: started and durable, waiting for a worker. Can be true mid-audit — the worker renders serially.'),
  queuePosition: z.number().optional().describe('status view: where this run stands, when queued and readable.'),
  progress: z
    .looseObject({
      phase: z.string().describe('fetching, rendering, assembling, complete or failed.'),
      steps: z
        .array(z.looseObject({ id: z.string(), kind: z.string(), label: z.string(), state: z.string() }))
        .describe('The durable work: the fetch pass, each rendered page, assembly. One step is one activity.'),
      checks: z
        .array(z.looseObject({ id: z.string(), title: z.string(), status: z.string() }))
        .describe("The audit's own verdicts, filling in as they are decided. Empty while the fetch pass runs."),
    })
    .optional()
    .describe(
      'status view: an OBJECT with phase, steps and checks — not a list. Absent when the run could ' +
        'not be queried. "Which check are we on" is steps; "how much is left" is checks.',
    ),
  pending: z
    .array(z.looseObject({ activityType: z.string(), activityId: z.string(), attempt: z.number(), state: z.string() }))
    .optional()
    .describe('status view: the units Temporal has in flight, with the attempt number of anything being retried.'),
  error: z.string().optional().describe('status view: why a finished run has no report. Absent otherwise.'),

  schemaVersion: z.number().optional().describe('report view: the audit document schema version.'),
  tool: z.looseObject({ name: z.string(), version: z.string() }).optional().describe('report view: what ran the audit.'),
  target: z.looseObject({ input: z.string(), origin: z.string() }).optional().describe('report view: what was audited.'),
  durationMs: z.number().optional().describe('report view: how long the audit took.'),
  requests: z.number().optional().describe('report view: how many HTTP requests the audit made at the target.'),
  browserPages: z.number().optional().describe('report view: pages rendered in a real browser.'),
  categories: z
    .array(z.looseObject({ category: z.string() }))
    .optional()
    .describe('report view: per-category pass/fail counts. There is deliberately no composite score.'),
  decisionClasses: z
    .looseObject({})
    .optional()
    .describe('report view: how many findings carry each decision class. Absent on a report written before the field existed.'),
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
  notes: z.array(z.string()).optional().describe('report view: what the audit could not do, in its own words.'),

  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  integrity: z
    .looseObject({ status: z.string().describe('clean or degraded.'), reason: z.string().optional() })
    .optional()
    .describe('Whether the run produced a whole document. Reported on the status view too, so a poller sees it.'),
});

const SERVER_CAPABILITIES = { tools: { listChanged: false } };

const CACHE_HINTS = { 'tools/list': { ttlMs: 3_600_000, cacheScope: 'public' } };

/**
 * @param {string} userAgent
 * @param {boolean} withDeep
 * @returns {string}
 */
function instructionsFor(userAgent, withDeep) {
  const base =
    'Audits any website for agent-readiness. It checks what a site says about itself over plain ' +
    'HTTP: robots.txt and its AI-agent rules, Content Signals, the sitemap, llms.txt and whether ' +
    'its links resolve, agents.md, the AI Catalog, the MCP server card it names, the A2A agent card, and whether the ' +
    'homepage and a content page actually serve markdown when asked for it. It checks behaviour ' +
    'rather than presence — a 200 from /llms.txt that is really the site\'s HTML 404 page is a ' +
    `failure here. It obeys the target's robots.txt and arrives as \`${userAgent}\`, so one audit ` +
    'is one visitor in the target log. ';
  const fast =
    `\`${TOOL_NAME}\` runs those checks and returns the finished report in the same call, in ` +
    'seconds, or a tool error that says why it could not finish — there is nothing to poll.';
  if (!withDeep) {
    return `${base}${fast} Rendered-page checks (Lighthouse, axe) are not part of this endpoint.`;
  }
  return (
    `${base}${fast} ` +
    `\`${DEEP_TOOL_NAME}\` adds the rendered half: it opens up to three of the site's own pages in ` +
    'a real browser and reports Lighthouse per-axis scores and axe-core violation counts across ' +
    'them. That takes minutes rather than seconds, so it returns a workflow ID immediately and ' +
    `\`${GET_AUDIT_TOOL_NAME}(workflowId, view)\` reads it back: view "status" until "done" is ` +
    'true, then "report" for the canonical JSON or "summary" for markdown. Deep audits are capped ' +
    'per caller and in total per day, because each one costs real browser time on a hosted worker. ' +
    'Powered by Temporal: a started audit is durable and survives a worker restart.'
  );
}

const TOOL_DESCRIPTION =
  'Audits one site for agent-readiness and returns the finished report in this call, or a tool ' +
  'error that says why it could not finish — there is ' +
  'nothing to poll and no second request to make. Takes seconds. structuredContent carries the ' +
  'canonical JSON, one entry per check with evidence and a fix; the text content is the same ' +
  'report as a markdown summary, ready to read to a person. The unit audited is a site, not a ' +
  'page: a path in the URL names one extra page, whose first 8,000 characters are measured for ' +
  'content share in the reading-budget-page row. One result per site per clock hour (UTC) is shared with ' +
  'other callers, so asking about a site somebody just asked about costs that site no second ' +
  'visit; pass fresh: true to force an audit of your own. The report says which it was in ' +
  'tool.path.';

/**
 * @param {unknown} body
 * @returns {{ status: number, payload: object } | null}
 */
export function refusalForBody(body) {
  if (!Array.isArray(body)) return null;
  return {
    status: 400,
    payload: {
      jsonrpc: '2.0',
      id: null,
      error: {
        code: -32600,
        message:
          'Invalid Request: this endpoint takes one request per POST, not a JSON-RPC batch. ' +
          'Batching was removed from the MCP specification in version 2025-06-18. Send each ' +
          'request as its own POST.',
      },
    },
  };
}

/**
 * @param {string} url
 * @param {(input: string) => { origin: string, url: URL }} normalise
 * @returns {string}
 */
export function originFor(url, normalise) {
  let target;
  try {
    target = normalise(url);
  } catch {
    throw new Error(`"${url}" is not a URL. Try https://example.com, or just example.com.`);
  }
  if (!/^https?:$/.test(target.url.protocol)) {
    throw new Error(`Only http and https targets are audited; "${url}" is neither.`);
  }
  return target.origin;
}

/**
 * @param {string} url
 * @param {(input: string) => { origin: string, url: URL }} normalise
 * @returns {string}
 */
export function runKeyFor(url, normalise) {
  const origin = originFor(url, normalise);
  return origin + normalise(url).url.pathname.replace(/\/+$/, '');
}

/**
 * @param {{ runAudit: (url: string, options: { fresh: boolean, origin: string }) => Promise<any>, renderSummary: (audit: any) => string, normaliseTarget: (input: string) => { origin: string, url: URL }, version: string, userAgent: string, deep?: { startAudit: (origin: string, url: string, call?: { href: string, key?: string }) => Promise<{ workflowId: string, reused?: boolean }>, readView: (workflowId: string, view: 'status' | 'report' | 'summary') => Promise<string>, }, }} engine
 * @returns {McpServer}
 */
export function createAuditServer({
  runAudit,
  renderSummary,
  normaliseTarget,
  version,
  userAgent,
  deep,
}) {
  const server = new McpServer(
    { name: SERVER_NAME, version },
    {
      instructions: instructionsFor(userAgent, Boolean(deep)),
      capabilities: SERVER_CAPABILITIES,
      cacheHints: CACHE_HINTS,
    },
  );

  server.registerTool(
    TOOL_NAME,
    {
      title: 'Audit a site for agent-readiness',
      description: TOOL_DESCRIPTION,
      inputSchema: z.object({
        url: z
          .string()
          .min(1)
          .describe(
            'The site to audit: https://example.com, or just example.com. A path names one extra ' +
              'page, measured in the reading-budget-page row; the unit audited is a site.',
          ),
        fresh: z
          .boolean()
          .optional()
          .describe(
            'Audit the site now rather than reusing the shared result for this UTC hour. Only ' +
              'worth setting when you have just changed the site and want to see the change; it ' +
              'costs the target a second visit and still counts against your rate limit exactly ' +
              'as a shared result does.',
          ),
      }),
      outputSchema: z.object(AUDIT_OUTPUT_SHAPE),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ url, fresh }) => {
      const origin = runKeyFor(url, normaliseTarget);
      const audit = await runAudit(url, { fresh: Boolean(fresh), origin });
      return {
        structuredContent: audit,
        content: [{ type: 'text', text: renderSummary(audit) }],
      };
    },
  );

  if (deep) registerDeepTools(server, deep, normaliseTarget);

  return server;
}

/**
 * @param {McpServer} server
 * @param {{ startAudit: Function, readView: Function }} deep
 * @param {(input: string) => { origin: string, url: URL }} normaliseTarget
 */
function registerDeepTools(server, deep, normaliseTarget) {
  server.registerTool(
    DEEP_TOOL_NAME,
    {
      title: 'Start a deep, browser-rendered audit of a site',
      description:
        'Starts a deep agent-readiness audit and returns its workflow ID straight away — it does ' +
        'NOT wait for the result and there is no report in this response. The deep tier opens up ' +
        "to three of the site's own pages in a real browser and reports Lighthouse's per-axis " +
        'scores and axe-core violation counts across them, on top of everything audit_site ' +
        `checks. It takes minutes. Poll ${GET_AUDIT_TOOL_NAME}(workflowId, view: "status") until ` +
        '"done" is true, then read view "report" or "summary". Deep audits are strictly capped ' +
        'per caller and per day; if you only need the HTTP-level checks, call audit_site instead ' +
        'and get the whole report in one call. A repeat is safe. A repeat from the same caller for ' +
        "the same site on the same UTC day returns that day's audit, with \"reused\": true, and starts " +
        'nothing, whether it is still running or finished; only if it failed does a new one start. ' +
        'To run a second audit of one site on one day, or to tie a retry to one request, send an ' +
        'idempotencyKey: a repeat of the same key for the same site from the same caller returns ' +
        "that key's audit. A caller's first five repeats in a UTC day, with or without a key, are " +
        'not counted against the cap; later repeats are. A key stays bound to its audit ' +
        `for ${IDEMPOTENCY_KEY_BINDING_DAYS} days after the audit ends, even if it failed, so send a new key for a new audit.`,
      inputSchema: z.object({
        url: z
          .string()
          .min(1)
          .describe(
            'The site to audit: https://example.com, or just example.com. A path names one extra ' +
              'page, measured in the reading-budget-page row; the unit audited is a site.',
          ),
        idempotencyKey: IDEMPOTENCY_KEY_SCHEMA.optional().describe(
          'Optional. 8 to 128 characters of letters, digits and . _ : -. Use the same key on every ' +
            'retry of one request, and a new key for each new audit. Without a key, a repeat for ' +
            "the same site on the same UTC day returns that day's audit.",
        ),
      }),
      outputSchema: z.object({
        workflowId: z.string().describe('Pass this to get_audit. Valid while Temporal keeps the run.'),
        origin: z.string(),
        tier: z.literal('deep'),
        reused: z
          .boolean()
          .optional()
          .describe(
            'Present and true when no new audit started because one already had: by this ' +
              'idempotencyKey, or without a key from your network for this site today. The ' +
              "caller's first five repeats in a UTC day are not counted against the cap; later ones " +
              'are. Absent on a new start.',
          ),
        expectedDuration: z.string(),
        nextStep: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ url, idempotencyKey }) => {
      const origin = originFor(url, normaliseTarget);
      const href = normaliseTarget(url).url.href;
      const call = idempotencyKey ? { href, key: idempotencyKey } : { href };
      const { workflowId, reused } = await deep.startAudit(origin, url, call);
      const structuredContent = {
        workflowId,
        origin,
        tier: 'deep',
        ...(reused ? { reused: true } : {}),
        expectedDuration: 'a few minutes',
        nextStep: `${GET_AUDIT_TOOL_NAME}("${workflowId}", "status")`,
      };
      const reusedBy = idempotencyKey
        ? `This idempotencyKey already started a deep audit of ${origin}`
        : `An audit of ${origin} from your network already started today`;
      const opening = reused
        ? `${reusedBy}, so no new audit started. ` +
          'Your first five repeats in a UTC day are not counted against the cap; later ones are. ' +
          '**It may still be running, and there are no findings in this response.**\n'
        : `Started a deep audit of ${origin}. **This is running now and is not finished, and ` +
          'there are no findings in this response.**\n';
      return {
        structuredContent,
        content: [
          {
            type: 'text',
            text:
              opening +
              `Workflow ID: ${workflowId}\n` +
              `Call ${GET_AUDIT_TOOL_NAME}("${workflowId}", "status") until "done" is true — ` +
              'expect a few minutes — then call it with view "report" if "succeeded" is true. If ' +
              '"queued" is true the audit is durable and waiting for the worker, and ' +
              '"queuePosition" says where it stands.',
          },
        ],
      };
    },
  );

  server.registerTool(
    GET_AUDIT_TOOL_NAME,
    {
      title: 'Read one deep audit',
      description:
        'Reads one audit started by deep_audit: view "status" for whether it has finished, ' +
        '"report" for the canonical JSON of a finished one, "summary" for the same report as ' +
        'markdown. Poll status until "done" is true, waiting "pollAfterSeconds" (' +
        `${STATUS_POLL_SECONDS} seconds) between reads — done means the run ended, either way — then ` +
        '"succeeded" says whether there is a report to read and "error" says why if there is not. ' +
        'While it runs, "progress" lists each unit of work and "pending" carries the attempt ' +
        'number of anything being retried. If the finished report is incomplete, "integrity" says ' +
        'so and says which half can still be read. Reading report or summary before the run ends ' +
        'is an error rather than a partial document. For status and report, structuredContent ' +
        'carries the same document as data, so there is no JSON to parse out of the text; summary ' +
        'is markdown, and its structuredContent is { view: "summary", markdown } carrying that ' +
        'same text. Note that "progress" on the status view is an object with "phase", "steps" ' +
        'and "checks", not a list; the output schema says so field by field.',
      inputSchema: z.object({
        workflowId: z
          .string()
          .min(1)
          .describe('The ID deep_audit returned, e.g. steward-audit-example.com-deep-1a2b3c4d.'),
        view: z
          .enum(['status', 'report', 'summary'])
          .optional()
          .describe('Which document to read. Defaults to status, the one that is always readable.'),
      }),
      outputSchema: GET_AUDIT_OUTPUT_SHAPE,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ workflowId, view }) => {
      const resolved = view ?? 'status';
      const text = await deep.readView(workflowId, resolved);
      if (resolved === 'summary') {
        return { structuredContent: { view: 'summary', markdown: text }, content: [{ type: 'text', text }] };
      }
      const document = JSON.parse(text);
      if (resolved === 'status' && document?.done === false) {
        const hinted = { ...document, pollAfterSeconds: STATUS_POLL_SECONDS };
        return {
          structuredContent: hinted,
          content: [{ type: 'text', text: `${JSON.stringify(hinted, null, 2)}\n` }],
        };
      }
      return { structuredContent: document, content: [{ type: 'text', text }] };
    },
  );
}
