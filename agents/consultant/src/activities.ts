import { createHash } from 'node:crypto';
import { Context, heartbeat, type Info } from '@temporalio/activity';
import type { Client } from '@temporalio/client';
import type { Caps } from './caps.js';
import type { DirectAudit } from './direct-audit.js';
import type { DeepAudits } from './direct-deep-audit.js';
import { normaliseOrigin, projectReport, projectSiteFacts } from './project.js';
import { refused, type Refusal, type SiteFactsInput, type SiteFactsResult, type ToolResult } from './tools.js';

export type SiteCall = { ok: true; data: unknown } | { ok: false; reason: 'rate_limited' | 'error' };

export interface SiteClient {
  fastAudit(origin: string): Promise<SiteCall>;
  siteFacts(): Promise<SiteCall>;
}

export interface DeepAuditHandle {
  workflowId: string;
  origin: string;
}

const HEARTBEAT_MS = 5_000;

export function deepAuditKeyFor(info: Pick<Info, 'workflowExecution' | 'activityId'>): string {
  const { workflowId = '', runId = '' } = info.workflowExecution ?? {};
  return createHash('sha256').update(`${workflowId}:${runId}:${info.activityId}`).digest('hex');
}

export interface ActivityDeps {
  site: SiteClient;
  directAudit: DirectAudit;
  deepAudits: DeepAudits;
  caps: Caps;
  // platform: a workflow cannot signal itself, so an activity sends the harness's close.
  client: Pick<Client, 'workflow'>;
}

async function withHeartbeats<R>(work: () => Promise<R>): Promise<R> {
  heartbeat();
  const beat = setInterval(heartbeat, HEARTBEAT_MS);
  try {
    return await work();
  } finally {
    clearInterval(beat);
  }
}

export function createActivities({ site, directAudit, deepAudits, caps, client }: ActivityDeps) {
  return {
    async consultantSettings(): Promise<Caps> {
      return caps;
    },

    async consultantFastAudit({ url }: { url: string }): Promise<ToolResult> {
      const origin = normaliseOrigin(url);
      if (!origin) return refused('invalid_url');
      const { cancellationSignal, log } = Context.current();
      return withHeartbeats(async () => {
        const direct = await directAudit(origin, cancellationSignal);
        if (direct.outcome === 'audited') return projectReport(direct.data, 'fast', origin);
        if (direct.outcome === 'failed') {
          log.error('the audit worker could not finish an audit', { origin, error: direct.cause });
          return refused('error');
        }
        log.error('the audit worker took no audit, so the public tool was used', { origin, error: direct.cause });
        const call = await site.fastAudit(origin);
        if (!call.ok) return refused(call.reason);
        return projectReport(call.data, 'fast', origin);
      });
    },

    async consultantSiteFacts({ topic }: SiteFactsInput): Promise<SiteFactsResult> {
      const call = await site.siteFacts();
      if (!call.ok) return refused(call.reason);
      return projectSiteFacts(call.data, topic);
    },

    async consultantStartDeepAudit({ url }: { url: string }): Promise<DeepAuditHandle | Refusal> {
      const origin = normaliseOrigin(url);
      if (!origin) return refused('invalid_url');
      const key = deepAuditKeyFor(Context.current().info);
      return withHeartbeats(async () => ({ workflowId: await deepAudits.start(origin, key), origin }));
    },

    async consultantAwaitDeepAudit({ workflowId, origin }: DeepAuditHandle): Promise<ToolResult> {
      const { cancellationSignal, log } = Context.current();
      const ended = await withHeartbeats(() => deepAudits.finish(workflowId, cancellationSignal));
      if (ended.outcome === 'audited') return projectReport(ended.data, 'deep', origin);
      log.error('a deep audit did not finish', { origin, workflowId, error: ended.cause });
      return refused('deep_audit_failed');
    },

    async consultantCloseSession({ workflowId }: { workflowId: string }): Promise<void> {
      await client.workflow.getHandle(workflowId).signal('close');
    },
  };
}

export type ConsultantActivities = ReturnType<typeof createActivities>;
