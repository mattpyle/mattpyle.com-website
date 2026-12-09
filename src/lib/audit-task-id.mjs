const TASK_ID_PATTERN = /^steward-audit-[A-Za-z0-9.-]{1,240}$/;

export function isAuditTaskId(id) {
  return typeof id === 'string' && TASK_ID_PATTERN.test(id);
}
