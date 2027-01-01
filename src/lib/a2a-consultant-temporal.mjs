import { WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError } from '@temporalio/client';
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

export const SESSION_EXECUTION_TIMEOUT = '3 hours';

const MEMO_CONTEXT_ID = 'a2a_context_id';
const MEMO_FIRST_MESSAGE_ID = 'a2a_first_message_id';

const CALL_TIMEOUT_MS = 6_000;
const QUERY_TIMEOUT_MS = 4_000;
const SENT_BEFORE_TIMEOUT_MS = 1_500;

export class ConsultantNotFound extends Error {
  constructor(taskId) {
    super(`No consultant session with id "${taskId}".`);
    this.name = 'ConsultantNotFound';
  }
}

function cancelRequested(description) {
  return description.raw?.workflowExtendedInfo?.cancelRequested === true;
}

const EVENTS_BEFORE_A_WORKER = 2;

function neverTaken(description) {
  const closing = description.status.name === 'RUNNING' ? 0 : 1;
  const asking = cancelRequested(description) ? 1 : 0;
  return description.historyLength <= EVENTS_BEFORE_A_WORKER + closing + asking;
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
    async start(text, { workflowId = consultantTaskIdFor(newUuid()), contextId, firstMessageId } = {}) {
      const client = await clientFor();
      try {
        await withDeadline(
          client.workflow.start(CONSULTANT_WORKFLOW_TYPE, {
            workflowId,
            taskQueue,
            args: [{ initial_message: { type: 'ask', payload: { text } } }],
            workflowIdReusePolicy: 'REJECT_DUPLICATE',
            workflowIdConflictPolicy: 'FAIL',
            workflowExecutionTimeout: SESSION_EXECUTION_TIMEOUT,
            ...(contextId === undefined
              ? {}
              : {
                  memo: {
                    [MEMO_CONTEXT_ID]: contextId,
                    ...(firstMessageId === undefined ? {} : { [MEMO_FIRST_MESSAGE_ID]: firstMessageId }),
                  },
                }),
          }),
          CALL_TIMEOUT_MS,
          'Temporal Cloud',
        );
        return { workflowId };
      } catch (err) {
        if (err instanceof WorkflowExecutionAlreadyStartedError) return { workflowId, reused: true };
        throw Object.assign(err instanceof Error ? err : new Error(String(err)), { maybeStarted: workflowId });
      }
    },

    async exists(taskId) {
      try {
        await sessionHandle(taskId);
        return true;
      } catch (err) {
        if (err instanceof ConsultantNotFound) return false;
        throw err;
      }
    },

    async read(taskId, { within } = {}) {
      const cap = (ms) => (within === undefined ? ms : Math.max(250, Math.min(ms, within)));
      const { handle, description } = await sessionHandle(taskId, cap(CALL_TIMEOUT_MS));
      const facts = {
        execution: description.status.name,
        contextId: description.memo?.[MEMO_CONTEXT_ID],
        firstMessageId: description.memo?.[MEMO_FIRST_MESSAGE_ID],
        ...(cancelRequested(description) ? { cancelRequested: true } : {}),
      };
      if (neverTaken(description)) return { ...facts, neverTaken: true, status: null, session: null };
      const status = await query(handle, AGENT_STATUS_QUERY, cap(QUERY_TIMEOUT_MS));
      const session = await query(handle, CONSULTANT_SESSION_QUERY, cap(QUERY_TIMEOUT_MS));
      return {
        ...facts,
        status: status.value ?? null,
        session: session.value ?? null,
        ...(status.error || session.error ? { queryError: status.error ?? session.error } : {}),
      };
    },

    /** @returns {Promise<{ turn_number?: number } | null>} */
    async sentBefore(taskId, updateId) {
      if (!isConsultantSessionId(taskId)) return null;
      const client = await clientFor();
      try {
        const sent = client.workflow.getHandle(taskId).getUpdateHandle(updateId);
        return (await withDeadline(sent.result(), SENT_BEFORE_TIMEOUT_MS, 'the consultant worker')) ?? null;
      } catch {
        return null;
      }
    },

    async answer(taskId, toolId, text, { updateId } = {}) {
      const { handle } = await sessionHandle(taskId);
      return await withDeadline(
        handle.executeUpdate(PROVIDE_CALLBACK_RESULT_UPDATE, {
          args: [{ tool_id: toolId, result: text, error: null }],
          updateId,
        }),
        CALL_TIMEOUT_MS,
        'the consultant worker',
      );
    },

    async decide(taskId, toolId, approved, { updateId, reason = 'refused by the caller' } = {}) {
      const { handle } = await sessionHandle(taskId);
      return await withDeadline(
        handle.executeUpdate(TOOL_APPROVAL_UPDATE, {
          args: [{ tool_id: toolId, approved, reason: approved ? null : reason }],
          updateId,
        }),
        CALL_TIMEOUT_MS,
        'the consultant worker',
      );
    },

    async send(taskId, text, { updateId } = {}) {
      const { handle } = await sessionHandle(taskId);
      return await withDeadline(
        handle.executeUpdate(SEND_AGENT_MESSAGE_UPDATE, { args: [{ type: 'ask', payload: { text } }], updateId }),
        CALL_TIMEOUT_MS,
        'the consultant worker',
      );
    },

    async cancel(taskId) {
      const { handle } = await sessionHandle(taskId);
      await withDeadline(handle.cancel(), CALL_TIMEOUT_MS, 'Temporal Cloud');
    },
  };
}

export const consultantEngine = createConsultantEngine(getClient);
