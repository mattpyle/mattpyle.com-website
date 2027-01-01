import { WorkflowExecutionAlreadyStartedError, WorkflowFailedError, type Client } from '@temporalio/client';

const AUDIT_WORKFLOW_TYPE = 'auditSiteWorkflow';
const AUDIT_TASK_QUEUE = 'steward-audit';
const DEEP_BUDGET_SECONDS = 420;
const EXECUTION_TIMEOUT = '30 minutes';
const ID_DIGEST_LENGTH = 24;

export type DeepAuditOutcome = { outcome: 'audited'; data: unknown } | { outcome: 'failed'; cause: unknown };

export interface DeepAudits {
  start(origin: string, key: string): Promise<string>;
  finish(workflowId: string, signal: AbortSignal): Promise<DeepAuditOutcome>;
}

type WorkflowClient = Pick<Client, 'withAbortSignal'> & { workflow: Pick<Client['workflow'], 'start' | 'getHandle'> };

function workflowIdFor(origin: string, key: string): string {
  const host = new URL(origin).host.replace(/[^a-z0-9.-]/gi, '-');
  return `steward-audit-${host}-deep-c${key.slice(0, ID_DIGEST_LENGTH)}`;
}

export function deepAuditsOn(client: WorkflowClient): DeepAudits {
  return {
    async start(origin, key) {
      const workflowId = workflowIdFor(origin, key);
      try {
        await client.workflow.start(AUDIT_WORKFLOW_TYPE, {
          workflowId,
          taskQueue: AUDIT_TASK_QUEUE,
          args: [{ url: origin, tier: 'deep', budgetSeconds: DEEP_BUDGET_SECONDS }],
          workflowIdReusePolicy: 'REJECT_DUPLICATE',
          workflowIdConflictPolicy: 'USE_EXISTING',
          workflowExecutionTimeout: EXECUTION_TIMEOUT,
        });
      } catch (err) {
        if (!(err instanceof WorkflowExecutionAlreadyStartedError)) throw err;
      }
      return workflowId;
    },

    async finish(workflowId, signal) {
      try {
        const data: unknown = await client.withAbortSignal(signal, () => client.workflow.getHandle(workflowId).result());
        return { outcome: 'audited', data };
      } catch (err) {
        if (signal.aborted) throw signal.reason;
        if (err instanceof WorkflowFailedError) return { outcome: 'failed', cause: err };
        throw err;
      }
    },
  };
}
