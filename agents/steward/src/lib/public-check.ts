export const PUBLIC_CHECK_CONSULTANT_SKILL = 'consult-on-a-site';
export const AUDIT_PLAN_SCHEMA = 'https://www.mattpyle.com/a2a/audit-plan.v1.json';
export const publicCheckQuestion = (origin: string) => `Run a fast audit of ${origin} and report on it.`;
export const PUBLIC_CHECK_FAILED = 'PublicCheckFailed';

export const SEND_START_TO_CLOSE_MS = 60_000;
export const POLL_START_TO_CLOSE_MS = 15_000;
export const AUDIT_START_TO_CLOSE_MS = 60_000;
export const POLL_INTERVAL = '15 seconds';
export const POLL_SCHEDULE_TO_CLOSE = '15 minutes';
export const RETRY_AFTER = '5 minutes';

export interface PublicCheckInput {
  origin: string;
}

export interface SentQuestion {
  taskId: string;
  expectsPlan?: boolean;
}

export type CheckName = 'consultant' | 'audit';

export interface CheckOutcome {
  check: CheckName;
  ok: boolean;
  detail: string;
}

export interface PublicCheckResult {
  origin: string;
  checks: CheckOutcome[];
}

export function summarisePublicCheck(checks: readonly CheckOutcome[]): string {
  return checks.map((each) => `${each.check} ${each.ok ? 'passed' : 'failed'} (${each.detail})`).join('; ');
}
