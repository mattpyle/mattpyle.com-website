import { createHash } from 'node:crypto';

export const DOMAIN = 'www.mattpyle.com';

export const A2A_DOMAIN = 'a2a-protocol.org';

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
  pushNotificationNotSupported: -32003,
  unsupportedOperation: -32004,
  contentTypeNotSupported: -32005,
  versionNotSupported: -32009,
});

export const A2A_ERROR_REASONS = Object.freeze({
  [ERROR_CODES.taskNotFound]: 'TASK_NOT_FOUND',
  [ERROR_CODES.taskNotCancelable]: 'TASK_NOT_CANCELABLE',
  [ERROR_CODES.pushNotificationNotSupported]: 'PUSH_NOTIFICATION_NOT_SUPPORTED',
  [ERROR_CODES.unsupportedOperation]: 'UNSUPPORTED_OPERATION',
  [ERROR_CODES.contentTypeNotSupported]: 'CONTENT_TYPE_NOT_SUPPORTED',
  [ERROR_CODES.versionNotSupported]: 'VERSION_NOT_SUPPORTED',
});

const DEFINED_BY_A2A = new Set(Object.values(A2A_ERROR_REASONS));

export function errorResponse(id, code, message, data) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data ? { data } : {}) } };
}

export function errorInfo(reason, metadata) {
  return {
    '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
    reason,
    domain: DEFINED_BY_A2A.has(reason) ? A2A_DOMAIN : DOMAIN,
    ...(metadata ? { metadata } : {}),
  };
}

/** @param {unknown} method */
export function loggedMethod(method) {
  return String(method).slice(0, 64);
}

/** @param {unknown} error */
export function logDetailOf(error) {
  return (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).replace(/\s+/g, ' ').slice(0, 300);
}

export function badRequest(violations) {
  return { '@type': 'type.googleapis.com/google.rpc.BadRequest', fieldViolations: violations };
}

/**
 * @param {any} message
 * @returns {string[]}
 */
export function textPartsOf(message) {
  if (!Array.isArray(message?.parts)) return [];
  return message.parts.flatMap((part) => (typeof part?.text === 'string' && part.text.trim() !== '' ? [part.text] : []));
}

export function readText(message) {
  const texts = textPartsOf(message);
  return texts.length === 0 ? null : texts.join('\n\n');
}

const FILE_AND_DATA_MEMBERS = ['raw', 'url', 'data', 'file'];

export function carriesFileOrData(message) {
  return Array.isArray(message?.parts) && message.parts.some(
    (part) => part && typeof part === 'object' && FILE_AND_DATA_MEMBERS.some((member) => part[member] !== undefined && part[member] !== null)
  );
}

/**
 * @param {string} taskId
 * @returns {string}
 */
export function contextIdForTask(taskId) {
  return uuidOf(`a2a-context:${taskId}`);
}

/**
 * @param {string} taskId
 * @param {string} text
 * @returns {string}
 */
export function statusMessageIdFor(taskId, text) {
  return uuidOf(`a2a-status-message:${taskId}:${text}`);
}

/** @param {string} source */
function uuidOf(source) {
  const hex = createHash('sha256').update(source).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
