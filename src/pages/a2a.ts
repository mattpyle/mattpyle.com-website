import type { APIRoute } from 'astro';
import {
  AUDIT_USER_AGENT,
  normaliseTarget,
  renderMarkdownSummary,
  runFastAudit,
} from '@mattpyle/steward/agent-audit/fast';
import digest from '../data/a2a-digest.json';
import { A2A_METHOD, A2A_METHODS, CANCEL_TASK_METHOD, GET_TASK_METHOD, STREAM_METHOD, respondOrStream } from '../lib/a2a-responder.mjs';
import { SSE_HEADERS, sseBody } from '../lib/a2a-sse.mjs';
import { configuredA2aObserver } from '../lib/a2a-admission.mjs';
import type { createA2aObserver } from '../lib/a2a-observations.mjs';
import { AUDIT_SKILL_ID, ASK_SKILL_ID, CONSULTANT_SKILL_ID, routeMessage } from '../lib/a2a-audit-skill.mjs';
import { consultantEngine } from '../lib/a2a-consultant-temporal.mjs';
import { sessionUuidFor } from '../lib/a2a-retry.mjs';
import { AUDIT_BUDGET_MS } from '../lib/fast-audit.mjs';
import { readText } from '../lib/a2a-rpc.mjs';
import { A2A_ENDPOINT_PATH, a2aFactsFrom, isSelfAuditUa, recordA2aRequest, recordHit } from '../lib/agent-hits.mjs';
import { identifyRequest } from '../lib/web-bot-auth.mjs';
import { isSignedBySteward } from '../lib/steward-signature.mjs';
import { observeWithoutFailingResponse } from '../lib/observe-without-failing.mjs';
import { originFor } from '../lib/mcp-audit-server.mjs';
import { checkRateLimit, clientIpFrom, refundReusedVerdict } from '../lib/mcp-rate-limit.mjs';
import { findDeepAudit, readAuditSnapshot, readTemporalConfig, startDeepAudit } from '../lib/mcp-temporal.mjs';
import { chargedDeepStart, mayLookUpOverCap, overCapDeepStart, refunded } from '../lib/mcp-deep-start.mjs';

export const prerender = false;

const CARD_URL = 'https://www.mattpyle.com/.well-known/agent-card.json';

const DEEP_ENABLED = readTemporalConfig() !== null;

function log(fields: Record<string, string | number>) {
  console.log(
    `[a2a] ${Object.entries(fields).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(' ')}`
  );
}

type DeepFacts = { deepStart: string; refund: string };

type DeepVerdict = Parameters<typeof chargedDeepStart>[0]['verdict'] & Parameters<typeof overCapDeepStart>[0]['verdict'];

const sessionRetries = {
  sessionUuidFor: ({ callerHash, day }: { callerHash?: string; day?: string }, message: { retryId: string; contextId: string | null; text: string }) => {
    const secret = process.env.MCP_AUDIT_RATE_SECRET;
    return secret && callerHash && day ? sessionUuidFor({ secret, callerHash, day, ...message }) : null;
  },
  mayLookUp: mayLookUpOverCap,
  refund: (verdict: DeepVerdict) => refunded(refundReusedVerdict, verdict),
};

function routeFor(params: { message?: unknown }) {
  const text = readText(params.message);
  return text === null ? null : routeMessage(params, text, { model: DEEP_ENABLED });
}

function countRequest(request: Request, body: unknown, now: Date) {
  const ua = request.headers.get('user-agent');
  observeWithoutFailingResponse(() => {
    const identity = identifyRequest(request);
    return recordHit({ event: 'surface', path: A2A_ENDPOINT_PATH, ua, identity });
  });
  let facts: ReturnType<typeof a2aFactsFrom> | undefined;
  observeWithoutFailingResponse(() => {
    facts = a2aFactsFrom(body, routeFor);
    return recordA2aRequest({ facts, now, selfAudit: isSelfAuditUa(ua) });
  });
  return facts;
}

const observe = configuredA2aObserver(process.env);

type TaskPayload = { result?: { id?: unknown; task?: { id?: unknown } } } | null | undefined;

function taskFact(payload: TaskPayload): { task?: string } {
  const id = payload?.result?.task?.id ?? payload?.result?.id;
  return typeof id === 'string' ? { task: id } : {};
}

export const POST: APIRoute = ({ request }) => handlePost(request, observe);

export async function handlePost(request: Request, observe?: ReturnType<typeof createA2aObserver>) {
  const startedAt = Date.now();
  const signed = observe && isSignedBySteward(request);
  const observation = observe?.(signed);
  const raw = await request.text();

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  const censusAt = new Date();
  const facts = countRequest(request, parsed, censusAt);
  observation?.request(facts, censusAt);

  let deepFacts: DeepFacts | null = null;
  const onDeepStart = (deepStart: string, refund: string) => {
    deepFacts = { deepStart, refund };
  };

  let allowance: { allowance?: 'own' } = {};
  const checkSessionLimit = async () => {
    const own = await (signed ?? isSignedBySteward(request));
    if (own) allowance = { allowance: 'own' };
    return checkRateLimit({ ip: clientIpFrom(request.headers), tier: own ? 'own-session' : 'session' });
  };

  const signal = { aborted: false };
  const opened = await respondOrStream(raw, {
    digest,
    version: request.headers.get('a2a-version') ?? new URL(request.url).searchParams.get('A2A-Version'),
    newId: () => crypto.randomUUID(),
    now: () => new Date().toISOString(),
    checkPace: async (tier: 'read' | 'cancel') => {
      const verdict = await checkRateLimit({ ip: clientIpFrom(request.headers), tier });
      if (verdict.allowed && verdict.counted === false) {
        log({ path: '/a2a', http: 'POST', outcome: `rate-uncounted/${tier}/${verdict.scope ?? 'unknown'}` });
      }
      return verdict;
    },
    audit: {
      originFor: (url: string) => originFor(url, normaliseTarget),
      checkLimit: (tier: 'fast' | 'deep') =>
        checkRateLimit({ ip: clientIpFrom(request.headers), tier }),
      runFast: (url: string) => runFastAudit(url, { policy: { totalBudgetMs: AUDIT_BUDGET_MS } }),
      startDeep: DEEP_ENABLED
        ? (origin: string, url: string, verdict: DeepVerdict) =>
            chargedDeepStart({ verdict, start: startDeepAudit, refund: refundReusedVerdict, onStart: onDeepStart })(
              origin,
              url,
              { href: normaliseTarget(url).url.href }
            )
        : () => {
            throw new Error('no Temporal connection is configured on this deployment');
          },
      overCapDeep: DEEP_ENABLED
        ? (verdict: DeepVerdict, url: string) =>
            overCapDeepStart({ verdict, call: { url }, normaliseTarget, find: findDeepAudit, onStart: onDeepStart })
        : undefined,
      readTask: readAuditSnapshot,
      renderSummary: renderMarkdownSummary,
    },
    consultant: DEEP_ENABLED
      ? {
          checkLimit: checkSessionLimit,
          checkDeepLimit: () => checkRateLimit({ ip: clientIpFrom(request.headers), tier: 'deep' }),
          engine: consultantEngine,
          retries: sessionRetries,
          onTurn: observation?.onTurn,
          startedAt,
          signal,
        }
      : undefined,
  });

  if ('events' in opened) {
    const ua = request.headers.get('user-agent') ?? '';
    let task: { task?: string } = {};
    return new Response(
      sseBody(opened.events, {
        signal,
        onEvent: (event) => {
          if (!task.task) task = taskFact(event);
          observation?.onEvent(event);
        },
        onEnd: (result, info) => {
          observation?.end(200, 'sse', result?.outcome, info);
          log({
            path: '/a2a',
            http: 'POST',
            outcome: info.error ? 'stream/internal-error' : (result?.outcome ?? 'stream/ended'),
            status: 200,
            bytes: raw.length,
            events: info.events,
            ms: Date.now() - startedAt,
            ...task,
            ...allowance,
            ...(info.aborted ? { aborted: 1 } : {}),
            ...((deepFacts as DeepFacts | null) ?? {}),
            ua,
            ...(result?.detail ? { detail: result.detail } : {}),
            ...(info.error ? { detail: String(info.error instanceof Error ? info.error.message : info.error).slice(0, 300) } : {}),
          });
        },
      }),
      { status: 200, headers: SSE_HEADERS }
    );
  }
  const { status, outcome, payload, detail } = opened;
  if (payload) observation?.onEvent(payload, 'json');
  observation?.end(status, 'json', outcome);

  log({
    path: '/a2a',
    http: 'POST',
    outcome,
    status,
    bytes: raw.length,
    ms: Date.now() - startedAt,
    ...taskFact(payload as TaskPayload),
    ...allowance,
    ...((deepFacts as DeepFacts | null) ?? {}),
    ua: request.headers.get('user-agent') ?? '',
    ...(detail ? { detail } : {}),
  });

  if (payload === null) return new Response(null, { status });

  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
};

export const GET: APIRoute = ({ request }) => {
  log({ path: '/a2a', http: 'GET', outcome: 'method-not-allowed', status: 405, ua: request.headers.get('user-agent') ?? '' });

  return new Response(
    JSON.stringify(
      {
        error: 'This is an A2A endpoint. It speaks JSON-RPC 2.0 over POST, not GET.',
        agentCard: CARD_URL,
        supportedMethods: A2A_METHODS,
        skills: [CONSULTANT_SKILL_ID, AUDIT_SKILL_ID, ASK_SKILL_ID],
        example: {
          method: 'POST',
          url: 'https://www.mattpyle.com/a2a',
          headers: { 'Content-Type': 'application/json' },
          body: {
            jsonrpc: '2.0',
            id: 1,
            method: A2A_METHOD,
            params: {
              message: {
                role: 'ROLE_USER',
                messageId: '1',
                parts: [{ text: 'What is this site about?' }],
                metadata: { skill: ASK_SKILL_ID },
              },
            },
          },
        },
        auditExample: {
          method: 'POST',
          url: 'https://www.mattpyle.com/a2a',
          headers: { 'Content-Type': 'application/json' },
          body: {
            jsonrpc: '2.0',
            id: 2,
            method: A2A_METHOD,
            params: {
              message: {
                role: 'ROLE_USER',
                messageId: '2',
                parts: [{ text: 'Run a deep audit of example.com' }],
                metadata: { skill: AUDIT_SKILL_ID },
              },
            },
          },
          then: `Poll ${GET_TASK_METHOD} with the returned task id until the state is TASK_STATE_COMPLETED.`,
        },
        consultantExample: {
          method: 'POST',
          url: 'https://www.mattpyle.com/a2a',
          headers: { 'Content-Type': 'application/json' },
          body: {
            jsonrpc: '2.0',
            id: 3,
            method: A2A_METHOD,
            params: {
              message: {
                role: 'ROLE_USER',
                messageId: '3',
                parts: [{ text: 'Check example.com and tell me what to fix first' }],
              },
            },
          },
          then:
            'A message that names no skill goes to Steward\'s model. The reply is a Task, completed with ' +
            'the answer as its artifact. Send the next message with the returned contextId. At ' +
            `TASK_STATE_INPUT_REQUIRED, reply with ${A2A_METHOD} and message.taskId set to that task's id; ` +
            `${CANCEL_TASK_METHOD} on a task that is still open cancels it and closes the session. If the turn is still running the ` +
            `Task reads TASK_STATE_WORKING: poll ${GET_TASK_METHOD}.`,
        },
        streaming:
          `${STREAM_METHOD} takes the same params as ${A2A_METHOD} and answers as Server-Sent Events ` +
          '(text/event-stream). Each event is a JSON-RPC response whose result is a StreamResponse: the ' +
          'task first, then an artifactUpdate with the answer and a statusUpdate with the final state. ' +
          'A comment line arrives at least every three seconds while a turn runs.',
        note:
          `The audit skill arrives at the site it audits as \`${AUDIT_USER_AGENT}\` and obeys its ` +
          'robots.txt. Audits are rate limited per caller and in total, and that budget is shared ' +
          'with the MCP endpoint at https://www.mattpyle.com/mcp. https://www.mattpyle.com/steward ' +
          'explains what one audit costs a site and how to refuse it.',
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
