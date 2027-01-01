import { randomUUID } from 'node:crypto';
import { Context } from '@temporalio/activity';
import { ApplicationFailure, ApplicationFailureCategory } from '@temporalio/common';
import { AUDIT_VERSION } from '../lib/agent-audit/safe-fetch.js';
import { stewardFetch } from '../lib/agent-audit/signed-fetch.js';
import {
  AUDIT_PLAN_SCHEMA,
  PUBLIC_CHECK_CONSULTANT_SKILL,
  publicCheckQuestion,
  type PublicCheckInput,
  type SentQuestion,
} from '../lib/public-check.js';

const ANSWER_MARGIN_MS = 2_000;
const FINISHED_BADLY = new Set(['TASK_STATE_FAILED', 'TASK_STATE_CANCELED', 'TASK_STATE_REJECTED']);
const ASKING = new Set(['TASK_STATE_INPUT_REQUIRED', 'TASK_STATE_AUTH_REQUIRED']);

interface RpcError {
  code?: number;
  message?: string;
  data?: unknown;
}

interface RpcReply {
  result?: unknown;
  error?: RpcError;
}

interface Part {
  text?: string;
  data?: { schema?: string; plans?: { site?: string }[] };
}

interface ConsultantTask {
  id?: string;
  status?: { state?: string; message?: { parts?: { text?: string }[] } };
  artifacts?: { parts?: Part[] }[];
  metadata?: { skill?: string; ended?: string };
}

function refused(message: string, type: string): ApplicationFailure {
  return ApplicationFailure.create({ type, message, nonRetryable: true });
}

function retried(message: string, type: string): ApplicationFailure {
  return ApplicationFailure.create({ type, message });
}

function rpcRepliesIn(text: string): RpcReply[] {
  const events = text
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice('data:'.length).trim());
  const replies: RpcReply[] = [];
  for (const candidate of events.length > 0 ? events : [text]) {
    try {
      const parsed = JSON.parse(candidate) as RpcReply;
      if (parsed && typeof parsed === 'object' && (parsed.result !== undefined || parsed.error !== undefined)) replies.push(parsed);
    } catch {
      continue;
    }
  }
  return replies;
}

async function postRpc(
  url: URL,
  method: string,
  params: object,
  headers: Record<string, string> = {},
): Promise<{ status: number; replies: RpcReply[] }> {
  const { cancellationSignal, info } = Context.current();
  const signal = AbortSignal.any([cancellationSignal, AbortSignal.timeout(info.startToCloseTimeoutMs - ANSWER_MARGIN_MS)]);
  try {
    const response = await stewardFetch()(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params }),
      signal,
    });
    return { status: response.status, replies: rpcRepliesIn(await response.text()) };
  } catch (err) {
    const cause = err instanceof Error && err.cause instanceof Error ? `: ${err.cause.message}` : '';
    throw retried(`${url.href} could not be read: ${err instanceof Error ? err.message : String(err)}${cause}`, 'Unreachable');
  }
}

function limitScopeOf(error: RpcError): string | undefined {
  const rows = Array.isArray(error.data) ? (error.data as { reason?: string; metadata?: { scope?: string } }[]) : [];
  const limited = rows.find((row) => row.reason === 'RATE_LIMITED');
  return limited ? (limited.metadata?.scope ?? 'unknown') : undefined;
}

async function callConsultant(origin: string, method: string, params: object): Promise<unknown[]> {
  const url = new URL('/a2a', origin);
  const { status, replies } = await postRpc(url, method, params, { 'a2a-version': '1.0' });
  const error = replies.find((reply) => reply.error)?.error;
  if (error) {
    const scope = limitScopeOf(error);
    if (scope !== undefined) {
      throw refused(
        `The check was refused by a limit (scope ${scope}), so the consultant itself was not tested. ${error.message ?? ''}`.trim(),
        'CheckRefusedByLimit',
      );
    }
    throw retried(`${url.href} answered ${method} with error ${error.code}: ${error.message}`, 'ConsultantError');
  }
  if (replies.length === 0) throw retried(`${url.href} answered ${method} with HTTP ${status} and no JSON-RPC reply`, 'ConsultantError');
  return replies.map((reply) => reply.result);
}

export async function sendConsultantQuestion(input: PublicCheckInput): Promise<SentQuestion> {
  const { workflowExecution, activityId } = Context.current().info;
  const events = (await callConsultant(input.origin, 'SendStreamingMessage', {
    message: {
      role: 'ROLE_USER',
      messageId: `${workflowExecution?.runId}:${activityId}`,
      parts: [{ text: publicCheckQuestion(input.origin) }],
      metadata: { skill: PUBLIC_CHECK_CONSULTANT_SKILL },
    },
  })) as ({ task?: ConsultantTask; statusUpdate?: { taskId?: string } } | null)[];
  const task = events[0]?.task;
  if (!task?.id || task.metadata?.skill !== PUBLIC_CHECK_CONSULTANT_SKILL) {
    throw refused('The stream did not open with a consultant task, so no question reached the consultant.', 'NotTheConsultant');
  }
  if (!events.some((event) => event?.statusUpdate?.taskId === task.id)) {
    throw retried(`The stream for task ${task.id} ended with no word on how the task stood.`, 'StreamCutShort');
  }
  return { taskId: task.id, expectsPlan: true };
}

function textOf(parts: { text?: string }[] | undefined): string {
  return (parts ?? []).map((part) => part.text ?? '').join('').trim();
}

function plansSite(parts: Part[] | undefined, origin: string): boolean {
  return (parts ?? []).some(
    ({ data }) => data?.schema === AUDIT_PLAN_SCHEMA && data.plans?.some((plan) => plan.site === origin),
  );
}

export async function readConsultantTask(input: PublicCheckInput & SentQuestion): Promise<{ answerChars: number }> {
  const [task] = (await callConsultant(input.origin, 'GetTask', { id: input.taskId })) as (ConsultantTask | undefined)[];
  const state = task?.status?.state ?? 'no state';
  const ended = task?.metadata?.ended;
  const said = textOf(task?.status?.message?.parts).slice(0, 200);
  const where = `Task ${input.taskId} reads ${state}${ended ? `, ended ${ended}` : ''}`;
  if (state === 'TASK_STATE_COMPLETED') {
    const parts = task?.artifacts?.[0]?.parts;
    const answer = textOf(parts);
    if (answer && !ended) {
      if (input.expectsPlan !== true || plansSite(parts, new URL(input.origin).origin)) return { answerChars: answer.length };
      throw refused(`${where}, with no plan for ${input.origin}, so its audit may not have run. It said: ${answer.slice(0, 200)}`, 'NoPlan');
    }
    throw refused(`${where}, with ${answer ? 'an answer from an ended session' : 'no answer'}.`, 'NoAnswer');
  }
  if (FINISHED_BADLY.has(state)) throw refused(`${where}: ${said}`, 'ConsultantFailed');
  if (ASKING.has(state)) throw refused(`${where}: it asked instead of answering.`, 'ConsultantAsked');
  throw ApplicationFailure.create({
    type: 'NotFinished',
    message: `${where}, not finished.`,
    category: ApplicationFailureCategory.BENIGN,
  });
}

export async function runPublicFastAudit(input: PublicCheckInput): Promise<{ path: string }> {
  const url = new URL('/mcp', input.origin);
  const { status, replies } = await postRpc(
    url,
    'tools/call',
    {
      name: 'audit_site',
      arguments: { url: input.origin, fresh: true },
      _meta: { 'io.modelcontextprotocol/clientInfo': { name: 'steward-audit', version: AUDIT_VERSION } },
    },
  );
  const [reply] = replies;
  if (reply?.error) throw retried(`audit_site was refused with HTTP ${status}: ${reply.error.message}`, 'AuditRefused');
  const result = reply?.result as
    | { isError?: boolean; content?: { text?: string }[]; structuredContent?: { tool?: { path?: string } } }
    | undefined;
  if (!result) throw retried(`${url.href} answered HTTP ${status} and no JSON-RPC reply`, 'AuditRefused');
  if (result.isError) throw retried(`audit_site failed: ${textOf(result.content).slice(0, 300)}`, 'AuditRefused');
  const path = result.structuredContent?.tool?.path;
  if (path === 'function') {
    throw retried("The audit ran in the website's function, so the audit worker did not run it.", 'AuditInFunction');
  }
  if (!path) throw retried('audit_site answered with no tool.path, so where it ran is unknown.', 'AuditRefused');
  return { path };
}
