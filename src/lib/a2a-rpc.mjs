import { createHash } from 'node:crypto';

export const DOMAIN = 'www.mattpyle.com';

export const AGENT_CARD_URL = `https://${DOMAIN}/.well-known/agent-card.json`;

export const ERROR_CODES = Object.freeze({
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  serverError: -32000,
  taskNotFound: -32001,
  taskNotCancelable: -32002,
  unsupportedOperation: -32004,
});

export function errorResponse(id, code, message, data) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data ? { data } : {}) } };
}

export function errorInfo(reason, metadata) {
  return {
    '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
    reason,
    domain: DOMAIN,
    ...(metadata ? { metadata } : {}),
  };
}

export function badRequest(violations) {
  return { '@type': 'type.googleapis.com/google.rpc.BadRequest', fieldViolations: violations };
}

export function readText(message) {
  if (!message || typeof message !== 'object' || !Array.isArray(message.parts)) return null;
  for (const part of message.parts) {
    if (part && typeof part === 'object' && typeof part.text === 'string' && part.text.trim() !== '') {
      return part.text;
    }
  }
  return null;
}

/**
 * @param {string} taskId
 * @returns {string}
 */
export function contextIdForTask(taskId) {
  const hex = createHash('sha256').update(`a2a-context:${taskId}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
