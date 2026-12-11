import { WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError } from '@temporalio/client';
import { createDeepStartersForTests } from '../../src/lib/mcp-temporal.mjs';

const REFUSES_AFTER_CLOSE = Object.freeze({
  REJECT_DUPLICATE: () => true,
  ALLOW_DUPLICATE_FAILED_ONLY: (status) => status === 'COMPLETED',
});

/**
 * @param {string | undefined} reusePolicy
 * @param {{ status: string } | undefined} latest
 * @returns {boolean}
 */
function refuses(reusePolicy, latest) {
  if (!latest) return false;
  if (latest.status === 'RUNNING') return true;
  return REFUSES_AFTER_CLOSE[reusePolicy ?? '']?.(latest.status) ?? false;
}

export function fakeTemporal() {
  const runs = new Map();
  const starts = [];
  const described = [];
  let runNumber = 0;
  const client = {
    workflow: {
      async start(type, options) {
        starts.push({ type, options });
        const history = runs.get(options.workflowId) ?? [];
        if (refuses(options.workflowIdReusePolicy, history.at(-1))) {
          throw new WorkflowExecutionAlreadyStartedError('Workflow execution already started', options.workflowId, type);
        }
        runs.set(options.workflowId, [...history, { type, status: 'RUNNING', runId: `run-${++runNumber}` }]);
        return {};
      },
      getHandle(workflowId) {
        return {
          async describe() {
            described.push(workflowId);
            const latest = runs.get(workflowId)?.at(-1);
            if (!latest) throw new WorkflowNotFoundError('not found', workflowId, undefined);
            return { type: latest.type, runId: latest.runId, status: { name: latest.status } };
          },
        };
      },
    },
  };
  const close = (workflowId, status) => {
    const latest = runs.get(workflowId)?.at(-1);
    if (!latest) throw new Error(`no run ${workflowId}`);
    latest.status = status;
  };
  return { ...createDeepStartersForTests(async () => client), runs, starts, described, close };
}

export function fakeStore() {
  const counts = new Map();
  const fetchImpl = async (_url, init) => {
    const replies = JSON.parse(init.body).map(([command, key]) => {
      if (command === 'INCR') counts.set(key, (counts.get(key) ?? 0) + 1);
      if (command === 'DECR') counts.set(key, (counts.get(key) ?? 0) - 1);
      return { result: command === 'EXPIRE' ? 1 : counts.get(key) };
    });
    return { ok: true, status: 200, json: async () => replies };
  };
  return { counts, fetchImpl };
}

export function countsOf(store) {
  const named = (part) => [...store.counts].find(([key]) => key.includes(part))?.[1] ?? 0;
  return { caller: named(':deep:caller:'), global: named(':deep:global:'), reuse: named(':deep:reuse:') };
}
