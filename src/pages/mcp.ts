import type { APIRoute } from 'astro';
import {
  AUDIT_USER_AGENT,
  AUDIT_VERSION,
  normaliseTarget,
  renderMarkdownSummary,
} from '@mattpyle/steward/agent-audit/fast';
import {
  createAuditServer,
  MCP_HANDLER_OPTIONS,
  MCP_TOOL_NAMES,
  refusalForBody,
  SERVER_NAME,
  tierFor,
  TOOL_NAME,
} from '../lib/mcp-audit-server.mjs';
import { createSiteFastAudit, TEMPORAL_ENABLED } from '../lib/fast-audit.mjs';
import { checkRateLimit, clientIpFrom, refundReusedStart } from '../lib/mcp-rate-limit.mjs';
import { findDeepAudit, readAuditView, startDeepAudit } from '../lib/mcp-temporal.mjs';
import { chargedDeepStart, overCapDeepStart } from '../lib/mcp-deep-start.mjs';
import { MCP_ENDPOINT_PATH, recordHit, recordMcpRequest } from '../lib/agent-hits.mjs';
import { identifyRequest } from '../lib/web-bot-auth.mjs';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { ipAddress } from '@vercel/functions';
import { observeWithoutFailingResponse } from '../lib/observe-without-failing.mjs';

export const prerender = false;

const RATE_LIMITED_CODE = -32000;

const DEEP_ENABLED = TEMPORAL_ENABLED;

const runAudit = createSiteFastAudit({ log: (fields) => log(fields) });

function log(fields: Record<string, string | number>) {
  console.log(
    `[mcp] ${Object.entries(fields)
      .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
      .join(' ')}`
  );
}

function idOf(body: unknown): string | number | null {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const id = (body as { id?: unknown }).id;
    if (typeof id === 'string' || typeof id === 'number') return id;
  }
  return null;
}

type AuditFacts = { auditPath: string; ms: number };

type DeepFacts = { deepStart: string; refund: string };

type Counter = { key: string; ttlSeconds: number };

const refundReused = (verdict: { charged?: Counter[]; reuse?: Counter }) =>
  refundReusedStart({ charged: verdict.charged ?? [], reuse: verdict.reuse as Counter });

function auditFields(facts: AuditFacts | null): Record<string, string | number> {
  return facts ? { auditPath: facts.auditPath, ms: facts.ms } : {};
}

function jsonResponse(payload: unknown, status: number, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...headers,
    },
  });
}

function countRequest(request: Request, body: unknown): void {
  observeWithoutFailingResponse(() => {
    const identity = identifyRequest(request, { address: ipAddress(request) ?? null });
    return recordHit({ event: 'surface', path: MCP_ENDPOINT_PATH, ua: request.headers.get('user-agent'), identity });
  });
  observeWithoutFailingResponse(() => recordMcpRequest({ body }));
}

export const POST: APIRoute = async ({ request }) => {
  const raw = await request.text();
  const ua = request.headers.get('user-agent') ?? '';

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    countRequest(request, undefined);
    log({ path: '/mcp', http: 'POST', outcome: 'parse-error', status: 400, bytes: raw.length, ua });
    return jsonResponse(
      { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: the request body is not JSON.' } },
      400
    );
  }

  countRequest(request, body);

  const refusal = refusalForBody(body);
  if (refusal) {
    log({ path: '/mcp', http: 'POST', outcome: 'batch-refused', status: refusal.status, bytes: raw.length, ua });
    return jsonResponse(refusal.payload, refusal.status);
  }

  let deepFacts: DeepFacts | null = null;
  const onDeepStart = (deepStart: string, refund: string) => {
    deepFacts = { deepStart, refund };
  };
  let deepStart: ((origin: string, url: string, keyed?: { key: string; href: string }) => Promise<{ workflowId: string; reused?: boolean }>) | null = null;

  const tier = tierFor(body);
  if (tier) {
    const verdict = await checkRateLimit({ ip: clientIpFrom(request.headers), tier });
    if (verdict.allowed && verdict.counted === false) {
      log({ path: '/mcp', http: 'POST', outcome: `rate-uncounted/${tier}/${verdict.scope ?? 'unknown'}`, ua });
    }
    if (tier === 'deep' && DEEP_ENABLED) {
      deepStart = verdict.allowed
        ? chargedDeepStart({ verdict, start: startDeepAudit, refund: refundReused, onStart: onDeepStart })
        : await overCapDeepStart({
            verdict,
            body,
            normaliseTarget,
            find: findDeepAudit,
            onStart: onDeepStart,
          });
    }
    if (!verdict.allowed && !deepStart) {
      log({
        path: '/mcp',
        http: 'POST',
        outcome: `rate-limited/${tier}/${verdict.scope}`,
        status: 429,
        retryAfter: verdict.retryAfterSeconds,
        ua,
      });
      return jsonResponse(
        {
          jsonrpc: '2.0',
          id: idOf(body),
          error: {
            code: RATE_LIMITED_CODE,
            message: `Rate limited: ${verdict.reason}. Try again in ${verdict.retryAfterSeconds} seconds.`,
            data: {
              tier,
              scope: verdict.scope,
              retryAfterSeconds: verdict.retryAfterSeconds,
              ...(verdict.limit === undefined ? {} : { limit: verdict.limit }),
            },
          },
        },
        429,
        { 'Retry-After': String(verdict.retryAfterSeconds) }
      );
    }
  }

  let audited: AuditFacts | null = null;

  const server = createAuditServer({
    runAudit: async (url: string, options: { fresh: boolean; origin: string }) => {
      const started = Date.now();
      try {
        const audit = await runAudit(url, options);
        audited = { auditPath: String(audit.tool?.path ?? 'unknown'), ms: Date.now() - started };
        return audit;
      } catch (err) {
        audited = { auditPath: 'error', ms: Date.now() - started };
        throw err;
      }
    },
    renderSummary: renderMarkdownSummary,
    normaliseTarget,
    version: AUDIT_VERSION,
    userAgent: AUDIT_USER_AGENT,
    ...(DEEP_ENABLED
      ? {
          deep: {
            startAudit: deepStart ?? ((origin: string, url: string) => startDeepAudit(origin, url)),
            readView: (workflowId: string, view: 'status' | 'report' | 'summary') =>
              readAuditView(workflowId, view, renderMarkdownSummary),
          },
        }
      : {}),
  });
  const handler = createMcpHandler(() => server, MCP_HANDLER_OPTIONS);

  try {
    const response = await handler.fetch(request, { parsedBody: body });

    const text = await response.text();
    log({
      path: '/mcp',
      http: 'POST',
      outcome: `ok/${(body as { method?: string })?.method ?? 'batch'}`,
      status: response.status,
      bytes: raw.length,
      ...auditFields(audited as AuditFacts | null),
      ...((deepFacts as DeepFacts | null) ?? {}),
      ua,
    });
    const headers = new Headers(response.headers);
    headers.set('Cache-Control', 'no-store');
    return new Response(text, { status: response.status, headers });
  } finally {
    await handler.close();
  }
};

export const GET: APIRoute = ({ request }) => {
  log({ path: '/mcp', http: 'GET', outcome: 'method-not-allowed', status: 405, ua: request.headers.get('user-agent') ?? '' });

  return new Response(
    JSON.stringify(
      {
        error: 'This is an MCP endpoint. It speaks the Streamable HTTP transport over POST, not GET.',
        transport: 'streamable-http',
        stateless: true,
        server: SERVER_NAME,
        docs: 'https://www.mattpyle.com/steward',
        tools: DEEP_ENABLED ? [...MCP_TOOL_NAMES] : [TOOL_NAME],
        example: {
          method: 'POST',
          url: 'https://www.mattpyle.com/mcp',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: TOOL_NAME, arguments: { url: 'https://example.com' } },
          },
        },
        note:
          'Audits are rate limited per caller and in total, with a separate and much smaller ' +
          'budget for the deep tier, which renders pages in a browser and takes minutes. A refusal ' +
          'is a 429 with a Retry-After header naming which limit was hit.',
      },
      null,
      2
    ),
    {
      status: 405,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        Allow: 'POST',
        'Cache-Control': 'no-store',
      },
    }
  );
};
