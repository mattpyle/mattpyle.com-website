import { createHash, createHmac } from 'node:crypto';
import { CONSULTANT_ID_PREFIX, consultantTaskIdFor, isConsultantSessionId } from './consultant-task-id.mjs';

const MIN_UNIQUE_MESSAGE_ID_CHARS = 16;

/**
 * @param {any} message
 * @returns {string | null}
 */
export function retryIdOf(message) {
  const id = message?.messageId;
  return typeof id === 'string' && id.length >= MIN_UNIQUE_MESSAGE_ID_CHARS ? id : null;
}

/** @param {{ retryId: string, text: string }} message */
export function updateIdFor({ retryId, text }) {
  return `a2a-${createHash('sha256').update(JSON.stringify([retryId, text])).digest('hex').slice(0, 40)}`;
}

/**
 * @param {{ secret: string, callerHash: string, day: string, retryId: string, contextId: string | null, text: string }} first
 * @returns {string}
 */
export function sessionUuidFor({ secret, callerHash, day, retryId, contextId, text }) {
  const hex = createHmac('sha256', secret)
    .update(`a2a-session:${JSON.stringify([callerHash, day, retryId, contextId, text])}`)
    .digest('hex');
  return uuidFrom(hex);
}

function uuidFrom(hex) {
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join('-');
}

export const MAX_CONTEXT_ID_CHARS = 256;

const HARD_TO_GUESS = /[0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i;
const ONE_CHARACTER = /^(.)\1*$/;

/**
 * @param {string} contextId
 * @returns {string | null}
 */
export function sessionIdForContext(contextId) {
  if (isConsultantSessionId(contextId)) return contextId;
  if (contextId.startsWith(CONSULTANT_ID_PREFIX) || contextId.length > MAX_CONTEXT_ID_CHARS) return null;
  const random = HARD_TO_GUESS.exec(contextId)?.[0].replaceAll('-', '');
  if (!random || ONE_CHARACTER.test(random)) return null;
  return consultantTaskIdFor(uuidFrom(createHash('sha256').update(`a2a-session:context:${contextId}`).digest('hex')));
}
