import { randomUUID } from 'node:crypto';
import { Context } from '@temporalio/activity';
import { ApplicationFailure, ApplicationFailureCategory } from '@temporalio/common';
import { AUDIT_VERSION } from '../lib/agent-audit/safe-fetch.js';
import { stewardFetch } from '../lib/agent-audit/signed-fetch.js';
import {
  AUDIT_START_TO_CLOSE_MS,
  POLL_START_TO_CLOSE_MS,
  PUBLIC_CHECK_CONSULTANT_SKILL,
  PUBLIC_CHECK_QUESTION,
  SEND_START_TO_CLOSE_MS,
  type PublicCheckInput,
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

interface ConsultantTask {
  id?: string;
  status?: { state?: string; message?: { parts?: { text?: string }[] } };
  artifacts?: { parts?: { text?: string }[] }[];
  metadata?: { skill?: string; ended?: string };
}

function refused(message: string, type: string): ApplicationFailure {
  return ApplicationFailure.create({ type, message, nonRetryable: true });
}

function retried(message: string, type: string): ApplicationFailure {
  return ApplicationFailure.create({ type, message });
}

function rpcReplyIn(text: string): RpcReply | undefined {
  const events = text
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice('data:'.length).trim());
  for (const candidate of events.length > 0 ? events : [text]) {
    try {
      const parsed = JSON.parse(candidate) as RpcReply;
      if (parsed && typeof parsed === 'object' && (parsed.result !== undefined || parsed.error !== undefined)) return parsed;
    } catch {
      continue;
    }
  }
  return undefined;
}

async function postRpc(
  url: URL,
  method: string,
  params: object,
  startToCloseMs: number,
): Promise<{ status: number; reply: RpcReply | undefined }> {
  const signal = AbortSignal.any([
    Context.current().cancellationSignal,
    AbortSignal.timeout(startToCloseMs - ANSWER_MARGIN_MS),
  ]);
  try {
    const response = await stewardFetch()(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params }),
      signal,
    });
    return { status: response.status, reply: rpcReplyIn(await response.text()) };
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

async function callConsultant(origin: string, method: string, params: object, startToCloseMs: number): Promise<unknown> {
  const url = new URL('/a2a', origin);
  const { status, reply } = await postRpc(url, method, params, startToCloseMs);
  if (reply?.error) {
    const scope = limitScopeOf(reply.error);
    if (scope !== undefined) {
      throw refused(
        `The check was refused by a limit (scope ${scope}), so the consultant itself was not tested. ${reply.error.message ?? ''}`.trim(),
        'CheckRefusedByLimit',
      );
    }
    throw retried(`${url.href} answered ${method} with error ${reply.error.code}: ${reply.error.message}`, 'ConsultantError');
  }
  if (!reply) throw retried(`${url.href} answered ${method} with HTTP ${status} and no JSON-RPC reply`, 'ConsultantError');
  return reply.result;
}

export async function sendConsultantQuestion(input: PublicCheckInput): Promise<{ taskId: string }> {
  const result = (await callConsultant(
    input.origin,
    'SendMessage',
    {
      message: {
        role: 'ROLE_USER',
        messageId: randomUUID(),
        parts: [{ text: PUBLIC_CHECK_QUESTION }],
        metadata: { skill: PUBLIC_CHECK_CONSULTANT_SKILL },
      },
      configuration: { returnImmediately: true },
    },
    SEND_START_TO_CLOSE_MS,
  )) as { task?: ConsultantTask } | undefined;
  const task = result?.task;
  if (!task?.id || task.metadata?.skill !== PUBLIC_CHECK_CONSULTANT_SKILL) {
    throw refused('SendMessage did not answer with a consultant task, so no question reached the consultant.', 'NotTheConsultant');
  }
  return { taskId: task.id };
}

function textOf(parts: { text?: string }[] | undefined): string {
  return (parts ?? []).map((part) => part.text ?? '').join('').trim();
}

export async function readConsultantTask(input: PublicCheckInput & { taskId: string }): Promise<{ answerChars: number }> {
  const task = (await callConsultant(input.origin, 'GetTask', { id: input.taskId }, POLL_START_TO_CLOSE_MS)) as
    | ConsultantTask
    | undefined;
  const state = task?.status?.state ?? 'no state';
  const ended = task?.metadata?.ended;
  const said = textOf(task?.status?.message?.parts).slice(0, 200);
  const where = `Task ${input.taskId} reads ${state}${ended ? `, ended ${ended}` : ''}`;
  if (state === 'TASK_STATE_COMPLETED') {
    const answer = textOf(task?.artifacts?.[0]?.parts);
    if (answer && !ended) return { answerChars: answer.length };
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
  const { status, reply } = await postRpc(
    url,
    'tools/call',
    {
      name: 'audit_site',
      arguments: { url: input.origin, fresh: true },
      _meta: { 'io.modelcontextprotocol/clientInfo': { name: 'steward-audit', version: AUDIT_VERSION } },
    },
    AUDIT_START_TO_CLOSE_MS,
  );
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
