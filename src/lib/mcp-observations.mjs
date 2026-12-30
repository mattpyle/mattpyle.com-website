import { createHmac, randomBytes } from 'node:crypto';
import { isAuditTaskId } from './audit-task-id.mjs';
import { DEEP_TOOL_NAME, GET_AUDIT_TOOL_NAME, MCP_TOOL_NAMES } from './mcp-audit-server.mjs';

const methods = new Set(['initialize', 'server/discover', 'tools/list', 'tools/call']);
const views = new Set(['status', 'report', 'summary']);
const MAX_PENDING = 32;
const MAX_REPLY_CHARS = 1_048_576;

function messageFor(text, contentType, id) {
  if (!text || text.length > MAX_REPLY_CHARS) return;
  const frames = contentType?.startsWith('text/event-stream')
    ? text.split(/\r?\n\r?\n/).map(frame => frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n'))
    : [text];
  for (const frame of frames) {
    if (!frame) continue;
    try {
      const message = JSON.parse(frame);
      if (message?.jsonrpc !== '2.0') continue;
      if (message.error && (message.id === id || message.id === null)) return message;
      if (Object.hasOwn(message, 'id') && message.id === id && message.result) return message;
    } catch {
      continue;
    }
  }
}

function facts(body, status, message, key) {
  const method = methods.has(body?.method) ? body.method : 'unknown';
  const tool = method === 'tools/call'
    ? MCP_TOOL_NAMES.includes(body.params?.name) ? body.params.name : 'unknown'
    : 'none';
  const row = { method, tool };
  const args = body?.params?.arguments;
  const view = args?.view === undefined ? 'status' : args.view;
  if (tool === GET_AUDIT_TOOL_NAME && views.has(view)) row.view = view;
  if (status === 429 || (status === 400 && Array.isArray(body))) row.refused = true;
  if (message?.error) row.rpcError = true;
  if (!message?.result || status < 200 || status >= 300 || row.rpcError) return row;

  row.hasResult = true;
  if (method !== 'tools/call') return row;
  if (message.result.isError) {
    row.isError = true;
    return row;
  }
  const result = message.result.structuredContent;
  if (!result) return row;
  const alias = id => 'audit-' + createHmac('sha256', key).update('mcp:audit:' + id).digest('hex').slice(0, 32);
  if (tool === DEEP_TOOL_NAME && isAuditTaskId(result.workflowId)) {
    if (result.reused === true) row.reused = true;
    else row.accepted = true;
    row.auditRef = alias(result.workflowId);
  }
  if (tool === GET_AUDIT_TOOL_NAME && row.view && isAuditTaskId(args?.workflowId)) {
    if (view === 'status') {
      if (result.workflowId !== args.workflowId || typeof result.done !== 'boolean') return row;
      row.done = result.done;
      if (result.done && typeof result.succeeded === 'boolean') row.succeeded = result.succeeded;
    }
    row.auditRef = alias(args.workflowId);
  }
  return row;
}

/**
 * @param {{ key: Uint8Array, sink: (row: object) => unknown }} options
 */
export function createMcpObserver({ key, sink }) {
  if (!(key instanceof Uint8Array) || key.length < 32) throw new Error('Expected a private observation key');
  let pending = 0;
  /**
   * @param {{body: unknown, status: number, text: string, contentType: string | null, durationMs: number}} input
   */
  return function observe({ body, status, text, contentType, durationMs }) {
    if (pending >= MAX_PENDING) return;
    const message = messageFor(text, contentType, body?.id);
    const row = {
      v: 1,
      source: 'mcp',
      eventId: 'e-' + randomBytes(16).toString('hex'),
      observedAt: new Date().toISOString(),
      httpStatus: status,
      durationMs: Math.min(86_400_000, Math.max(0, Math.round(durationMs))),
      ...facts(body, status, message, key),
    };
    pending++;
    return Promise.resolve().then(() => sink(row)).finally(() => { pending--; });
  };
}
