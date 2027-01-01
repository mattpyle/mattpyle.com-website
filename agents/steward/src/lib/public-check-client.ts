import { randomUUID } from 'node:crypto';
import { ApplicationFailure, ApplicationFailureCategory } from '@temporalio/common';
import { AUDIT_VERSION } from './agent-audit/safe-fetch.js';
import { stewardFetch } from './agent-audit/signed-fetch.js';
import { AUDIT_PLAN_SCHEMA, PUBLIC_CHECK_CONSULTANT_SKILL } from './public-check.js';

const FINISHED_BADLY = new Set(['TASK_STATE_FAILED', 'TASK_STATE_CANCELED', 'TASK_STATE_REJECTED']);
const ASKING = new Set(['TASK_STATE_INPUT_REQUIRED', 'TASK_STATE_AUTH_REQUIRED']);

export const REFUSED_BY_LIMIT = new Set(['CheckRefusedByLimit', 'AuditRefusedByLimit']);

export interface CallLimits {
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface AuditPlan {
  site?: string;
  audit?: string;
  fixes?: unknown[];
}

export interface ConsultantReading {
  state: string;
  ended?: string;
  said: string;
  answer: string;
  plans: AuditPlan[];
  where: string;
}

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
  data?: { schema?: string; plans?: AuditPlan[] };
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
  limits: CallLimits,
  headers: Record<string, string> = {},
): Promise<{ status: number; replies: RpcReply[] }> {
  const timeout = AbortSignal.timeout(limits.timeoutMs);
  const signal = limits.signal ? AbortSignal.any([limits.signal, timeout]) : timeout;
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

async function callConsultant(origin: string, method: string, params: object, limits: CallLimits): Promise<unknown[]> {
  const url = new URL('/a2a', origin);
  const { status, replies } = await postRpc(url, method, params, limits, { 'a2a-version': '1.0' });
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

export async function askConsultant(
  input: { origin: string; question: string; messageId: string },
  limits: CallLimits,
): Promise<{ taskId: string }> {
  const message = {
    role: 'ROLE_USER',
    messageId: input.messageId,
    parts: [{ text: input.question }],
    metadata: { skill: PUBLIC_CHECK_CONSULTANT_SKILL },
  };
  const events = (await callConsultant(input.origin, 'SendStreamingMessage', { message }, limits)) as (
    | { task?: ConsultantTask; statusUpdate?: { taskId?: string } }
    | null
  )[];
  const task = events[0]?.task;
  if (!task?.id || task.metadata?.skill !== PUBLIC_CHECK_CONSULTANT_SKILL) {
    throw refused('The stream did not open with a consultant task, so no question reached the consultant.', 'NotTheConsultant');
  }
  if (!events.some((event) => event?.statusUpdate?.taskId === task.id)) {
    throw retried(`The stream for task ${task.id} ended with no word on how the task stood.`, 'StreamCutShort');
  }
  return { taskId: task.id };
}

function textOf(parts: { text?: string }[] | undefined): string {
  return (parts ?? []).map((part) => part.text ?? '').join('').trim();
}

export async function readConsultant(input: { origin: string; taskId: string }, limits: CallLimits): Promise<ConsultantReading> {
  const [task] = (await callConsultant(input.origin, 'GetTask', { id: input.taskId }, limits)) as (ConsultantTask | undefined)[];
  const state = task?.status?.state ?? 'no state';
  const ended = task?.metadata?.ended;
  const parts = task?.artifacts?.[0]?.parts;
  return {
    state,
    ended,
    said: textOf(task?.status?.message?.parts),
    answer: textOf(parts),
    plans: (parts ?? []).flatMap(({ data }) => (data?.schema === AUDIT_PLAN_SCHEMA ? (data.plans ?? []) : [])),
    where: `Task ${input.taskId} reads ${state}${ended ? `, ended ${ended}` : ''}`,
  };
}

export function isAsking(reading: ConsultantReading): boolean {
  return ASKING.has(reading.state);
}

export function answerIn(reading: ConsultantReading, planFor?: string): string {
  const { state, ended, answer, plans, where } = reading;
  if (state === 'TASK_STATE_COMPLETED') {
    if (answer && !ended) {
      if (planFor === undefined || plans.some((plan) => plan.site === new URL(planFor).origin)) return answer;
      throw refused(`${where}, with no plan for ${planFor}, so its audit may not have run. It said: ${answer.slice(0, 200)}`, 'NoPlan');
    }
    throw refused(`${where}, with ${answer ? 'an answer from an ended session' : 'no answer'}.`, 'NoAnswer');
  }
  if (FINISHED_BADLY.has(state)) throw refused(`${where}: ${reading.said.slice(0, 200)}`, 'ConsultantFailed');
  if (isAsking(reading)) throw refused(`${where}: it asked instead of answering.`, 'ConsultantAsked');
  throw ApplicationFailure.create({
    type: 'NotFinished',
    message: `${where}, not finished.`,
    category: ApplicationFailureCategory.BENIGN,
  });
}

export async function auditOverMcp(origin: string, limits: CallLimits): Promise<{ path: string }> {
  const url = new URL('/mcp', origin);
  const { status, replies } = await postRpc(
    url,
    'tools/call',
    {
      name: 'audit_site',
      arguments: { url: origin, fresh: true },
      _meta: { 'io.modelcontextprotocol/clientInfo': { name: 'steward-audit', version: AUDIT_VERSION } },
    },
    limits,
  );
  const [reply] = replies;
  if (reply?.error) {
    throw retried(`audit_site was refused with HTTP ${status}: ${reply.error.message}`, status === 429 ? 'AuditRefusedByLimit' : 'AuditRefused');
  }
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
