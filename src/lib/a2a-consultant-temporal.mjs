import { WithStartWorkflowOperation, WorkflowNotFoundError } from '@temporalio/client';
import { randomUUID } from 'node:crypto';
import {
  CONSULTANT_SESSION_QUERY,
  CONSULTANT_TASK_QUEUE,
  CONSULTANT_WORKFLOW_TYPE,
  consultantTaskIdFor,
  isConsultantSessionId,
} from './consultant-task-id.mjs';
import { getClient, withDeadline } from './mcp-temporal.mjs';

export const SEND_AGENT_MESSAGE_UPDATE = 'send_agent_message';
export const TOOL_APPROVAL_UPDATE = 'tool_approval';
export const PROVIDE_CALLBACK_RESULT_UPDATE = 'provide_callback_result';
export const AGENT_STATUS_QUERY = 'agent_status';
export const CLOSE_SIGNAL = 'close';

export const SESSION_EXECUTION_TIMEOUT = '3 hours';

const CALL_TIMEOUT_MS = 6_000;
const QUERY_TIMEOUT_MS = 4_000;

export class ConsultantNotFound extends Error {
  constructor(taskId) {
    super(`No consultant session with id "${taskId}".`);
    this.name = 'ConsultantNotFound';
  }
}

async function query(handle, name, timeoutMs = QUERY_TIMEOUT_MS) {
  try {
    return { value: await withDeadline(handle.query(name), timeoutMs, 'the consultant worker') };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * @param {() => Promise<import('@temporalio/client').Client>} clientFor
 * @param {{ taskQueue?: string, newUuid?: () => string }} [options]
 */
export function createConsultantEngine(clientFor, { taskQueue = CONSULTANT_TASK_QUEUE, newUuid = randomUUID } = {}) {
  async function sessionHandle(taskId, timeoutMs = CALL_TIMEOUT_MS) {
    if (!isConsultantSessionId(taskId)) throw new ConsultantNotFound(taskId);
    const client = await clientFor();
    const handle = client.workflow.getHandle(taskId);
    let description;
    try {
      description = await withDeadline(handle.describe(), timeoutMs, 'Temporal Cloud');
    } catch (err) {
      if (err instanceof WorkflowNotFoundError) throw new ConsultantNotFound(taskId);
      throw err;
    }
    if (description.type !== CONSULTANT_WORKFLOW_TYPE) throw new ConsultantNotFound(taskId);
    return { handle, description };
  }

  return {
    async start(text) {
      const client = await clientFor();
      const workflowId = consultantTaskIdFor(newUuid());
      const startWorkflowOperation = new WithStartWorkflowOperation(CONSULTANT_WORKFLOW_TYPE, {
        workflowId,
        taskQueue,
        args: [{}],
        workflowIdConflictPolicy: 'FAIL',
        workflowExecutionTimeout: SESSION_EXECUTION_TIMEOUT,
      });
      try {
        await withDeadline(
          client.workflow.executeUpdateWithStart(SEND_AGENT_MESSAGE_UPDATE, {
            args: [{ type: 'ask', payload: { text } }],
            startWorkflowOperation,
          }),
          CALL_TIMEOUT_MS,
          'the consultant worker',
        );
        return { workflowId, accepted: true };
      } catch (err) {
        const started = await withDeadline(startWorkflowOperation.workflowHandle(), 500, 'the start').then(
          () => true,
          () => false,
        );
        if (started) return { workflowId, accepted: false };
        throw err;
      }
    },

    async read(taskId, { within } = {}) {
      const cap = (ms) => (within === undefined ? ms : Math.max(250, Math.min(ms, within)));
      const { handle, description } = await sessionHandle(taskId, cap(CALL_TIMEOUT_MS));
      const status = await query(handle, AGENT_STATUS_QUERY, cap(QUERY_TIMEOUT_MS));
      const session = await query(handle, CONSULTANT_SESSION_QUERY, cap(QUERY_TIMEOUT_MS));
      return {
        execution: description.status.name,
        status: status.value ?? null,
        session: session.value ?? null,
        ...(status.error || session.error ? { queryError: status.error ?? session.error } : {}),
      };
    },

    async answer(taskId, toolId, text) {
      const { handle } = await sessionHandle(taskId);
      await withDeadline(
        handle.executeUpdate(PROVIDE_CALLBACK_RESULT_UPDATE, {
          args: [{ tool_id: toolId, result: text, error: null }],
        }),
        CALL_TIMEOUT_MS,
        'the consultant worker',
      );
    },

    async decide(taskId, toolId, approved) {
      const { handle } = await sessionHandle(taskId);
      await withDeadline(
        handle.executeUpdate(TOOL_APPROVAL_UPDATE, {
          args: [{ tool_id: toolId, approved, reason: approved ? null : 'refused by the caller' }],
        }),
        CALL_TIMEOUT_MS,
        'the consultant worker',
      );
    },

    async send(taskId, text) {
      const { handle } = await sessionHandle(taskId);
      await withDeadline(
        handle.executeUpdate(SEND_AGENT_MESSAGE_UPDATE, { args: [{ type: 'ask', payload: { text } }] }),
        CALL_TIMEOUT_MS,
        'the consultant worker',
      );
    },

    async close(taskId) {
      const { handle } = await sessionHandle(taskId);
      await withDeadline(handle.signal(CLOSE_SIGNAL), CALL_TIMEOUT_MS, 'Temporal Cloud');
    },
  };
}

export const consultantEngine = createConsultantEngine(getClient);
