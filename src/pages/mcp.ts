import type { APIRoute } from 'astro';
import {
  AUDIT_USER_AGENT,
  AUDIT_VERSION,
  normaliseTarget,
  renderMarkdownSummary,
} from '@mattpyle/steward/agent-audit/fast';
import {
  createAuditServer,
  deepCallFrom,
  MCP_HANDLER_OPTIONS,
  MCP_TOOL_NAMES,
  refusalForBody,
  SERVER_NAME,
  tierFor,
  TOOL_NAME,
} from '../lib/mcp-audit-server.mjs';
import { loggedMethod } from '../lib/a2a-rpc.mjs';
import { createSiteFastAudit, TEMPORAL_ENABLED } from '../lib/fast-audit.mjs';
import { MCP_ENDPOINT_URL } from '../data/site-origin.mjs';
import { checkRateLimit, clientIpFrom, refundReusedVerdict } from '../lib/mcp-rate-limit.mjs';
import { findDeepAudit, readAuditView, startDeepAudit } from '../lib/mcp-temporal.mjs';
import { chargedDeepStart, overCapDeepStart } from '../lib/mcp-deep-start.mjs';
import { MCP_ENDPOINT_PATH, isSelfAuditUa, recordHit, recordMcpRequest } from '../lib/agent-hits.mjs';
import { identifyRequest } from '../lib/web-bot-auth.mjs';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { configuredMcpObserver } from '../lib/mcp-admission.mjs';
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

function auditFields(facts: AuditFacts | null): Record<string, string | number> {
  return facts ? { auditPath: facts.auditPath, ms: facts.ms } : {};
}

function countRequest(request: Request, body: unknown): void {
  const ua = request.headers.get('user-agent');
  observeWithoutFailingResponse(() => {
    const identity = identifyRequest(request);
    return recordHit({ event: 'surface', path: MCP_ENDPOINT_PATH, ua, identity });
  });
  observeWithoutFailingResponse(() => recordMcpRequest({ body, selfAudit: isSelfAuditUa(ua) }));
}

const observer = configuredMcpObserver(process.env);
export const POST: APIRoute = ({ request }) => handlePost(request, observer);

type McpObserver = ReturnType<typeof import('../lib/mcp-observations.mjs').createMcpObserver>;

export async function handlePost(request: Request, observe?: McpObserver) {
  const started = observe ? performance.now() : 0;

  function respond(text: string, status: number, headers: Headers) {
    headers.set('Cache-Control', 'no-store');
    const response = new Response(text, { status, headers });
    if (observe) {
      observeWithoutFailingResponse(() =>
        observe({ body, status, text, contentType: headers.get('content-type'), durationMs: performance.now() - started })
      );
    }
    return response;
  }

  function jsonResponse(payload: unknown, status: number, headers: Record<string, string> = {}) {
    return respond(JSON.stringify(payload), status, new Headers({ 'Content-Type': 'application/json; charset=utf-8', ...headers }));
  }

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
  let deepStart: ((origin: string, url: string, call?: { href: string; key?: string }) => Promise<{ workflowId: string; reused?: boolean }>) | null = null;

  const tier = tierFor(body);
  if (tier) {
    const verdict = await checkRateLimit({ ip: clientIpFrom(request.headers), tier });
    if (verdict.allowed && verdict.counted === false) {
      log({ path: '/mcp', http: 'POST', outcome: `rate-uncounted/${tier}/${verdict.scope ?? 'unknown'}`, ua });
    }
    if (tier === 'deep' && DEEP_ENABLED) {
      deepStart = verdict.allowed
        ? chargedDeepStart({ verdict, start: startDeepAudit, refund: refundReusedVerdict, onStart: onDeepStart })
        : await overCapDeepStart({
            verdict,
            call: deepCallFrom(body),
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
      outcome: `ok/${loggedMethod((body as { method?: unknown })?.method ?? 'batch')}`,
      status: response.status,
      bytes: raw.length,
      ...auditFields(audited as AuditFacts | null),
      ...((deepFacts as DeepFacts | null) ?? {}),
      ua,
    });
    return respond(text, response.status, new Headers(response.headers));
  } finally {
    await handler.close();
  }
}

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
          url: MCP_ENDPOINT_URL,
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
