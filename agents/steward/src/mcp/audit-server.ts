import { randomUUID } from 'node:crypto';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WorkflowNotFoundError, type Client, type WorkflowHandle } from '@temporalio/client';
import { z } from 'zod';
import { QUEUE_AUDIT } from '../config.js';
import {
  auditWorkflowIdFor,
  DEEP_BUDGET_SECONDS,
  FAST_BUDGET_SECONDS,
} from '../lib/agent-audit/deep-contract.js';
import { GET_AUDIT_OUTPUT_SHAPE } from './get-audit-output.js';
import { normaliseTarget } from '../lib/agent-audit/checks.js';
import { AUDIT_VERSION } from '../lib/agent-audit/safe-fetch.js';
import { renderMarkdownSummary } from '../lib/agent-audit/render.js';
import type { AuditResult } from '../lib/agent-audit/result.js';
import {
  auditSiteWorkflow,
  getAuditState,
  type AuditProgress,
  type AuditSiteState,
  type AuditTier,
} from '../workflows/audit-site.js';

export const SERVER_NAME = 'steward-audit';

export const SERVER_VERSION = AUDIT_VERSION;

function uriFor(workflowId: string, view: 'status' | 'report' | 'summary'): string {
  return `steward://audit/${workflowId}/${view}`;
}

interface AuditStatus {
  workflowId: string;
  url: string;
  tier: AuditTier;
  execution: string;
  phase: AuditSiteState['phase'] | 'unknown';
  note: string;
  done: boolean;
  succeeded: boolean;
  startedAt?: string;
  finishedAt?: string;
  reportUri: string;
  summaryUri: string;
  progress?: AuditProgress;
  error?: string;
}

async function failureMessage(handle: WorkflowHandle, execution: string): Promise<string> {
  const GENERIC = ['Workflow execution failed', 'Activity task failed'];
  try {
    await handle.result();
  } catch (err) {
    let current: unknown = err;
    let best = '';
    for (let depth = 0; current instanceof Error && depth < 6; depth++) {
      if (current.message && !GENERIC.includes(current.message)) best = current.message;
      current = (current as Error).cause;
    }
    if (best) return best;
  }
  return `the audit ended ${execution}`;
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

async function readState(
  client: Client,
  workflowId: string,
): Promise<{ status: AuditStatus; result?: AuditResult; handle: WorkflowHandle }> {
  const handle = client.workflow.getHandle(workflowId);
  let description;
  try {
    description = await handle.describe();
  } catch (err) {
    if (err instanceof WorkflowNotFoundError) {
      throw new Error(
        `No audit with workflow ID "${workflowId}". Start one with the audit_site tool; ` +
          'an ID is only valid for as long as Temporal keeps that run\'s history.',
      );
    }
    throw err;
  }

  let state: AuditSiteState | undefined;
  let queryError: string | undefined;
  try {
    state = await handle.query(getAuditState);
  } catch (err) {
    queryError = err instanceof Error ? err.message : String(err);
  }

  const execution = description.status.name;
  const done = execution !== 'RUNNING';
  const succeeded = execution === 'COMPLETED';
  const status: AuditStatus = {
    workflowId,
    url: state?.url ?? 'unknown',
    tier: state?.tier ?? 'fast',
    execution,
    phase: state?.phase ?? 'unknown',
    note: state?.note ?? queryError ?? 'no state — the run may have ended before it reported any',
    done,
    succeeded,
    startedAt: description.startTime?.toISOString(),
    finishedAt: description.closeTime?.toISOString(),
    reportUri: uriFor(workflowId, 'report'),
    summaryUri: uriFor(workflowId, 'summary'),
    ...(state?.progress ? { progress: state.progress } : {}),
  };
  if (done && !succeeded) {
    status.error = await failureMessage(handle, execution);
  }
  return { status, result: state?.result, handle };
}

async function readReport(client: Client, workflowId: string): Promise<AuditResult> {
  const { status, result } = await readState(client, workflowId);
  if (result) return result;
  if (status.execution === 'RUNNING') {
    throw new Error(
      `Audit ${workflowId} is still running (${status.note}). Read ${status.reportUri} again in a few seconds.`,
    );
  }
  throw new Error(`Audit ${workflowId} produced no report: ${status.error ?? status.execution}.`);
}

type AuditView = 'status' | 'report' | 'summary';

async function readView(client: Client, workflowId: string, view: AuditView): Promise<string> {
  if (view === 'status') {
    const { status } = await readState(client, workflowId);
    return json(status);
  }
  const result = await readReport(client, workflowId);
  return view === 'summary' ? `${renderMarkdownSummary(result)}\n` : json(result);
}

export function createAuditMcpServer(client: Client): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        'Audits any website for agent-readiness: robots.txt, sitemap, llms.txt, agents.md, ' +
        'markdown content negotiation, the well-known discovery documents, and — on the deep ' +
        'tier — Lighthouse and axe over pages rendered in a real browser. audit_site returns a ' +
        'workflow ID immediately; the audit itself takes seconds (fast) to minutes (deep). Then ' +
        'call get_audit(workflowId, view) — view "status" until done is true, at which point ' +
        'succeeded says whether there is a report and error says why if there is not, then view ' +
        '"report" for the JSON or "summary" for markdown. The same three documents are also served ' +
        'as steward://audit/<workflowId>/{status,report,summary} resources, for clients that read ' +
        "resources; get_audit is the path that works in every client. It obeys the target's " +
        'robots.txt and identifies itself as steward-audit.',
    },
  );

  server.registerTool(
    'audit_site',
    {
      title: 'Audit a site for agent-readiness',
      description:
        'Starts an agent-readiness audit of one site and returns its workflow ID straight away — ' +
        'it does not wait for the result. Poll get_audit(workflowId, view: "status") until done is ' +
        'true (done means the run ended, and succeeded says whether it ended with a report), then ' +
        'call get_audit with view "report" for the canonical JSON, or "summary" for a markdown ' +
        'digest of the same document. The deep tier renders up to three ' +
        'pages in a browser and takes minutes; pass fast: true for the HTTP checks alone, which ' +
        'take seconds.',
      inputSchema: {
        url: z
          .string()
          .min(1)
          .describe('The site to audit: https://example.com, or just example.com. A path names one extra page, measured in the reading-budget-page row; the unit audited is a site.'),
        fast: z
          .boolean()
          .optional()
          .describe('Skip the browser: HTTP checks only, seconds rather than minutes. Defaults to false.'),
      },
      outputSchema: {
        workflowId: z.string(),
        origin: z.string(),
        tier: z.enum(['fast', 'deep']),
        statusUri: z.string(),
        reportUri: z.string(),
        summaryUri: z.string(),
        expectedDuration: z.string(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ url, fast }) => {
      let origin: string;
      try {
        ({ origin } = normaliseTarget(url));
      } catch {
        throw new Error(`"${url}" is not a URL. Try https://example.com, or just example.com.`);
      }
      if (!/^https?:$/.test(new URL(origin).protocol)) {
        throw new Error(`Only http and https targets are audited; "${url}" is neither.`);
      }

      const tier: AuditTier = fast === true ? 'fast' : 'deep';
      const workflowId = auditWorkflowIdFor(origin, tier, randomUUID().slice(0, 8));

      await client.workflow.start(auditSiteWorkflow, {
        workflowId,
        taskQueue: QUEUE_AUDIT,
        args: [
          {
            url,
            tier,
            budgetSeconds: tier === 'fast' ? FAST_BUDGET_SECONDS : DEEP_BUDGET_SECONDS,
          },
        ],
      });

      const structuredContent = {
        workflowId,
        origin,
        tier,
        statusUri: uriFor(workflowId, 'status'),
        reportUri: uriFor(workflowId, 'report'),
        summaryUri: uriFor(workflowId, 'summary'),
        expectedDuration: tier === 'fast' ? 'seconds' : 'a few minutes',
      };
      return {
        structuredContent,
        content: [
          {
            type: 'text' as const,
            text:
              `Auditing ${origin} (${tier} tier). This is running now and is not finished.\n` +
              `Workflow ID: ${workflowId}\n` +
              `Call get_audit("${workflowId}", "status") until "done" is true (expect ${structuredContent.expectedDuration}), ` +
              'then get_audit with view "report" if "succeeded" is true; if it is false, "error" says why.\n' +
              `The same documents are at ${structuredContent.statusUri} and ${structuredContent.reportUri} ` +
              'for clients that read resources.',
          },
        ],
      };
    },
  );

  server.registerTool(
    'get_audit',
    {
      title: 'Read one audit',
      description:
        'Reads one started audit: view "status" for whether it has finished, "report" for the ' +
        'canonical JSON of a finished one, "summary" for the same report as markdown. Poll status ' +
        'until done is true — done means the run ended, either way — then succeeded says whether ' +
        'there is a report to read, and error says why if there is not. Reading report or summary ' +
        'before then is an error rather than a partial document. Takes the workflowId audit_site ' +
        'returned. For status and report, structuredContent carries the same document as data; ' +
        'summary is markdown, and its structuredContent is { view: "summary", markdown } carrying ' +
        'that same text. Note that "progress" on the status view is an object with "phase", ' +
        '"steps" and "checks", not a list; the output schema says so field by field.',
      inputSchema: {
        workflowId: z
          .string()
          .min(1)
          .describe('The ID audit_site returned, e.g. steward-audit-example.com-fast-1a2b3c4d.'),
        view: z
          .enum(['status', 'report', 'summary'])
          .optional()
          .describe('Which document to read. Defaults to status, the one that is always readable.'),
      },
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
      const text = await readView(client, workflowId, resolved);
      const structuredContent =
        resolved === 'summary'
          ? { view: 'summary' as const, markdown: text }
          : (JSON.parse(text) as Record<string, unknown>);
      return { structuredContent, content: [{ type: 'text' as const, text }] };
    },
  );

  const template = (view: 'status' | 'report' | 'summary') =>
    new ResourceTemplate(`steward://audit/{workflowId}/${view}`, { list: undefined });

  server.registerResource(
    'audit-status',
    template('status'),
    {
      title: 'Audit status',
      description:
        'Whether one audit has finished, and what it is doing if not. Poll this until "done" is ' +
        'true — that means the run ended, either way — then read "succeeded" to learn whether ' +
        'there is a report, and "error" for why there is not.',
      mimeType: 'application/json',
    },
    async (uri, { workflowId }) => {
      const text = await readView(client, String(workflowId), 'status');
      return { contents: [{ uri: uri.href, mimeType: 'application/json', text }] };
    },
  );

  server.registerResource(
    'audit-report',
    template('report'),
    {
      title: 'Audit report (canonical JSON)',
      description:
        'The finished audit: every check with its verdict, evidence, and fix. The same document ' +
        '`steward audit-url --json` writes. Errors while the audit is still running.',
      mimeType: 'application/json',
    },
    async (uri, { workflowId }) => {
      const text = await readView(client, String(workflowId), 'report');
      return { contents: [{ uri: uri.href, mimeType: 'application/json', text }] };
    },
  );

  server.registerResource(
    'audit-summary',
    template('summary'),
    {
      title: 'Audit summary (markdown)',
      description:
        'The same finished audit as a markdown digest: per-category counts and the ranked fix ' +
        'list. Derived from the report, never measured separately.',
      mimeType: 'text/markdown',
    },
    async (uri, { workflowId }) => {
      const text = await readView(client, String(workflowId), 'summary');
      return { contents: [{ uri: uri.href, mimeType: 'text/markdown', text }] };
    },
  );

  return server;
}
