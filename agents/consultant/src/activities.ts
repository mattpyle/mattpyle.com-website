import { createHash } from 'node:crypto';
import { Context, heartbeat, sleep, type Info } from '@temporalio/activity';
import type { Client } from '@temporalio/client';
import type { Caps } from './caps.js';
import { normaliseOrigin, projectReport, projectSiteFacts } from './project.js';
import { refused, type Refusal, type SiteFactsInput, type SiteFactsResult, type ToolResult } from './tools.js';

export type SiteCall = { ok: true; data: unknown } | { ok: false; reason: 'rate_limited' | 'error' };

export interface SiteClient {
  fastAudit(origin: string): Promise<SiteCall>;
  startDeepAudit(origin: string, idempotencyKey: string): Promise<SiteCall>;
  readDeepAudit(workflowId: string, view: 'status' | 'report'): Promise<SiteCall>;
  siteFacts(): Promise<SiteCall>;
}

export interface DeepAuditHandle {
  workflowId: string;
  origin: string;
}

const DEEP_WORKFLOW_ID = /^[A-Za-z0-9._:-]{1,200}$/;

export function deepAuditKeyFor(info: Pick<Info, 'workflowExecution' | 'activityId'>): string {
  const { workflowId = '', runId = '' } = info.workflowExecution ?? {};
  return createHash('sha256').update(`${workflowId}:${runId}:${info.activityId}`).digest('hex');
}

export interface ActivityDeps {
  site: SiteClient;
  caps: Caps;
  // platform: a workflow cannot signal itself, so an activity sends the harness's close.
  client: Pick<Client, 'workflow'>;
  pollMs?: number;
}

export function createActivities({ site, caps, client, pollMs = 10_000 }: ActivityDeps) {
  return {
    async consultantSettings(): Promise<Caps> {
      return caps;
    },

    async consultantFastAudit({ url }: { url: string }): Promise<ToolResult> {
      const origin = normaliseOrigin(url);
      if (!origin) return refused('invalid_url');
      const call = await site.fastAudit(origin);
      if (!call.ok) return refused(call.reason);
      return projectReport(call.data, 'fast', origin);
    },

    async consultantSiteFacts({ topic }: SiteFactsInput): Promise<SiteFactsResult> {
      const call = await site.siteFacts();
      if (!call.ok) return refused(call.reason);
      return projectSiteFacts(call.data, topic);
    },

    async consultantStartDeepAudit({ url }: { url: string }): Promise<DeepAuditHandle | Refusal> {
      const origin = normaliseOrigin(url);
      if (!origin) return refused('invalid_url');
      const { info } = Context.current();
      const prior = info.heartbeatDetails as Partial<DeepAuditHandle> | undefined;
      if (typeof prior?.workflowId === 'string' && prior.origin === origin) {
        return { workflowId: prior.workflowId, origin };
      }
      const call = await site.startDeepAudit(origin, deepAuditKeyFor(info));
      if (!call.ok) return refused(call.reason);
      const workflowId = (call.data as { workflowId?: unknown } | null)?.workflowId;
      if (typeof workflowId !== 'string' || !DEEP_WORKFLOW_ID.test(workflowId)) return refused('error');
      const handle = { workflowId, origin };
      heartbeat(handle);
      return handle;
    },

    async consultantAwaitDeepAudit({ workflowId, origin }: DeepAuditHandle): Promise<ToolResult> {
      for (;;) {
        heartbeat();
        const status = await site.readDeepAudit(workflowId, 'status');
        if (!status.ok) {
          if (status.reason === 'rate_limited') return refused('rate_limited');
          throw new Error('deep audit status read failed');
        }
        const s = status.data as { done?: unknown; succeeded?: unknown } | null;
        if (s?.done === true) {
          if (s.succeeded !== true) return refused('deep_audit_failed');
          const report = await site.readDeepAudit(workflowId, 'report');
          if (!report.ok) throw new Error('deep audit report read failed');
          return projectReport(report.data, 'deep', origin);
        }
        await sleep(pollMs);
      }
    },

    async consultantCloseSession({ workflowId }: { workflowId: string }): Promise<void> {
      await client.workflow.getHandle(workflowId).signal('close');
    },
  };
}

export type ConsultantActivities = ReturnType<typeof createActivities>;
