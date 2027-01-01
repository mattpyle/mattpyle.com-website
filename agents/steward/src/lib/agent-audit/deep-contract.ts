import type { AuditResult, CheckStatus } from './result.js';

export const AUDIT_WORKFLOW_TYPE = 'auditSiteWorkflow';

export const AUDIT_TASK_QUEUE = 'steward-audit';

export const AUDIT_STATE_QUERY = 'getAuditState';

export const BLOCKED_TARGET = 'BlockedTarget';

export const FAST_BUDGET_SECONDS = 120;
export const DEEP_BUDGET_SECONDS = 420;

export const DEFAULT_MAX_PAGES = 3;

export const DEFAULT_PAGE_TIMEOUT_MS = 90_000;

export const MIN_PAGE_BUDGET_MS = 20_000;

export type AuditTier = 'fast' | 'deep';

export function auditWorkflowIdFor(origin: string, tier: AuditTier, id: string): string {
  const host = new URL(origin).host.replace(/[^a-z0-9.-]/gi, '-');
  return `steward-audit-${host}-${tier}-${id}`;
}

export interface AuditSiteInput {
  url: string;
  tier: AuditTier;
  budgetSeconds: number;
}

export type StepState = 'pending' | 'running' | 'done' | 'failed' | 'skipped';

export interface AuditStep {
  id: string;
  kind: 'fetch' | 'page' | 'assembly';
  label: string;
  state: StepState;
  detail?: string;
}

export interface AuditProgress {
  phase: 'fetching' | 'rendering' | 'assembling' | 'complete' | 'failed';
  steps: AuditStep[];
  checks: Array<{ id: string; title: string; status: CheckStatus }>;
}

export interface AuditSiteState {
  url: string;
  tier: AuditTier;
  phase: 'auditing' | 'complete';
  note: string;
  progress: AuditProgress;
  result?: AuditResult;
}

export interface PendingActivity {
  activityType: string;
  activityId: string;
  attempt: number;
  state: 'scheduled' | 'started';
}

export const AUDIT_FAST_ACTIVITY_TYPE = 'auditSiteFast';

export const AUDIT_FAST_TASK_QUEUE = 'steward-audit-fast';

export const HEARTBEAT_MS = 5_000;

export const AUDIT_FAST_HEARTBEAT_TIMEOUT_MS = 15_000;

export function fastAuditActivityIdFor(origin: string, at: Date): string {
  const hour = at.toISOString().slice(0, 13);
  return `audit:${origin}:${hour}`;
}
