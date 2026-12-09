export const CONSULTANT_WORKFLOW_TYPE = 'AuditConsultant';

export const CONSULTANT_TASK_QUEUE = 'audit-consultant';

export const CONSULTANT_SESSION_QUERY = 'consultant_session';

export const CONSULTANT_ID_PREFIX = 'a2a-consultant-';

const TASK_ID_PATTERN =
  /^(a2a-consultant-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:-t([1-9][0-9]{0,2}))?$/;

/**
 * @returns {{ sessionId: string, turn: number | null } | null}
 */
export function parseConsultantTaskId(id) {
  const match = typeof id === 'string' ? TASK_ID_PATTERN.exec(id) : null;
  return match ? { sessionId: match[1], turn: match[2] === undefined ? null : Number(match[2]) } : null;
}

export function isConsultantTaskId(id) {
  return parseConsultantTaskId(id) !== null;
}

export function isConsultantSessionId(id) {
  return parseConsultantTaskId(id)?.turn === null;
}

export function consultantTurnTaskId(sessionId, turn) {
  return `${sessionId}-t${turn}`;
}

/** @param {string} uuid */
export function consultantTaskIdFor(uuid) {
  return `${CONSULTANT_ID_PREFIX}${String(uuid).toLowerCase()}`;
}
