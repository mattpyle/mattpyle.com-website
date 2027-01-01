import {
  ApplicationFailure,
  Client,
  Connection,
  WorkflowExecutionAlreadyStartedError,
  WorkflowIdConflictPolicy,
  WorkflowIdReusePolicy,
  WorkflowNotFoundError,
} from '@temporalio/client';
import { createHash, randomUUID } from 'node:crypto';
import {
  AUDIT_STATE_QUERY,
  AUDIT_TASK_QUEUE,
  AUDIT_WORKFLOW_TYPE,
  DEEP_BUDGET_SECONDS,
  auditWorkflowIdFor,
} from '@mattpyle/steward/agent-audit/deep-contract';
import { logDetailOf } from './a2a-rpc.mjs';
import { isAuditTaskId } from './audit-task-id.mjs';
import { BLOCKED_TARGET } from './mcp-fast-standalone.mjs';

const CONNECT_TIMEOUT_MS = 8_000;

const DESCRIBE_TIMEOUT_MS = 6_000;

const QUERY_TIMEOUT_MS = 4_000;

const QUEUE_SCAN_LIMIT = 50;

const START_FAILED = 'The deep audit could not be started. Try again in a minute.';

const READ_FAILED = 'The audit could not be read. It may still be running; read it again in a minute.';

const QUERY_FAILED = 'the audit worker did not answer the progress query';

/**
 * @param {string} step
 * @param {unknown} error
 */
function logFailure(step, error) {
  console.warn(`[deep-audit] step=${JSON.stringify(step)} detail=${JSON.stringify(logDetailOf(error))}`);
}

/**
 * @param {string} step
 * @param {unknown} error
 * @param {string} text
 */
function failureFor(step, error, text) {
  logFailure(step, error);
  return new Error(text, { cause: error });
}

export function readTemporalConfig(env = process.env) {
  const address = env.TEMPORAL_ADDRESS ?? '';
  const namespace = env.TEMPORAL_NAMESPACE ?? '';
  const apiKey = env.TEMPORAL_API_KEY ?? '';
  if (!address || !namespace || !apiKey) return null;
  return { address, namespace, apiKey };
}

export function withDeadline(promise, ms, what) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not answer within ${ms / 1000}s`)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

let clientPromise = null;

export async function getClient() {
  const config = readTemporalConfig();
  if (!config) {
    throw new Error(
      'The deep tier is not configured on this deployment: no Temporal connection is set. ' +
        'The fast audit_site tool answers either way — it runs the audit in this function ' +
        'when there is no Temporal to run it on.',
    );
  }
  if (!clientPromise) {
    clientPromise = withDeadline(
      Connection.connect({
        address: config.address,
        tls: true,
        apiKey: config.apiKey,
        metadata: { 'temporal-namespace': config.namespace },
      }),
      CONNECT_TIMEOUT_MS,
      'Temporal Cloud',
    )
      .then((connection) => new Client({ connection, namespace: config.namespace }))
      .catch((err) => {
        clientPromise = null;
        throw failureFor(
          'connect',
          err,
          'The deep tier could not reach Temporal. ' +
            'The fast audit_site tool answers either way — it falls back to running the audit ' +
            'in this function.',
        );
      });
  }
  return clientPromise;
}

export const KEYED_ID_VERSION = 'deep-idem:v1';

const KEYED_ID_HEX_LENGTH = 24;

const KEYED_START_POLICIES = Object.freeze({
  workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
  workflowIdConflictPolicy: WorkflowIdConflictPolicy.FAIL,
});

export const KEYLESS_ID_VERSION = 'deep-auto:v1';

const KEYLESS_START_POLICIES = Object.freeze({
  workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE_FAILED_ONLY,
  workflowIdConflictPolicy: WorkflowIdConflictPolicy.FAIL,
});

/**
 * @param {string} origin
 * @param {{ callerHash: string, href: string, key: string }} keyed
 * @returns {string}
 */
export function keyedDeepWorkflowId(origin, { callerHash, href, key }) {
  const digest = createHash('sha256')
    .update([KEYED_ID_VERSION, callerHash, href, key].join('\n'))
    .digest('hex')
    .slice(0, KEYED_ID_HEX_LENGTH);
  return auditWorkflowIdFor(origin, 'deep', `k${digest}`);
}

/**
 * @param {string} origin
 * @param {{ callerHash: string, href: string, day: string }} keyless
 * @returns {string}
 */
export function keylessDeepWorkflowId(origin, { callerHash, href, day }) {
  const digest = createHash('sha256')
    .update([KEYLESS_ID_VERSION, callerHash, href, day].join('\n'))
    .digest('hex')
    .slice(0, KEYED_ID_HEX_LENGTH);
  return auditWorkflowIdFor(origin, 'deep', `a${digest}`);
}

/**
 * @param {string} origin
 * @param {{ callerHash: string, href: string, key?: string, day?: string }} derived
 * @returns {string | null}
 */
export function derivedDeepWorkflowId(origin, derived) {
  if (typeof derived.key === 'string') return keyedDeepWorkflowId(origin, { ...derived, key: derived.key });
  if (typeof derived.day === 'string') return keylessDeepWorkflowId(origin, { ...derived, day: derived.day });
  return null;
}

function derivedStart(origin, derived) {
  if (!derived) return null;
  const workflowId = derivedDeepWorkflowId(origin, derived);
  if (!workflowId) return null;
  return { workflowId, policies: typeof derived.key === 'string' ? KEYED_START_POLICIES : KEYLESS_START_POLICIES };
}

/**
 * @param {string} origin
 * @param {string} url
 * @param {{ callerHash: string, href: string, key?: string, day?: string }} [derived]
 * @returns {Promise<{ workflowId: string, origin: string, tier: 'deep', reused?: true }>}
 */
export async function startDeepAudit(origin, url, derived) {
  return startWith(getClient, origin, url, derived);
}

async function startWith(clientFor, origin, url, derived) {
  const client = await clientFor();
  const derivedId = derivedStart(origin, derived);
  const workflowId = derivedId?.workflowId ?? auditWorkflowIdFor(origin, 'deep', randomUUID().slice(0, 8));

  try {
    await withDeadline(
      client.workflow.start(AUDIT_WORKFLOW_TYPE, {
        workflowId,
        taskQueue: AUDIT_TASK_QUEUE,
        args: [{ url, tier: 'deep', budgetSeconds: DEEP_BUDGET_SECONDS }],
        ...(derivedId ? derivedId.policies : {}),
      }),
      DESCRIBE_TIMEOUT_MS,
      'Temporal Cloud',
    );
  } catch (err) {
    if (derivedId && err instanceof WorkflowExecutionAlreadyStartedError) {
      return { workflowId, origin, tier: 'deep', reused: true };
    }
    throw failureFor('start', err, START_FAILED);
  }

  return { workflowId, origin, tier: 'deep' };
}

/**
 * @param {string} workflowId
 * @returns {Promise<boolean>}
 */
export async function findDeepAudit(workflowId) {
  return findWith(getClient, workflowId);
}

async function findWith(clientFor, workflowId) {
  if (!isAuditTaskId(workflowId)) return false;
  const client = await clientFor();
  try {
    const description = await withDeadline(
      client.workflow.getHandle(workflowId).describe(),
      DESCRIBE_TIMEOUT_MS,
      'Temporal Cloud',
    );
    return description.type === AUDIT_WORKFLOW_TYPE;
  } catch (err) {
    if (err instanceof WorkflowNotFoundError) return false;
    throw failureFor('find', err, READ_FAILED);
  }
}

export function createDeepStartersForTests(clientFor) {
  return {
    startDeepAudit: (origin, url, derived) => startWith(clientFor, origin, url, derived),
    findDeepAudit: (workflowId) => findWith(clientFor, workflowId),
  };
}

async function queuePositionFor(client, workflowId, startedAt) {
  if (!startedAt) return undefined;
  try {
    let ahead = 0;
    let seen = 0;
    const query = `WorkflowType = '${AUDIT_WORKFLOW_TYPE}' AND ExecutionStatus = 'Running'`;
    for await (const execution of client.workflow.list({ query })) {
      if (++seen > QUEUE_SCAN_LIMIT) break;
      if (execution.workflowId === workflowId) continue;
      if (execution.startTime && execution.startTime < startedAt) ahead++;
    }
    return ahead + 1;
  } catch {
    return undefined;
  }
}

function pendingFrom(description) {
  const raw = description?.raw?.pendingActivities ?? [];
  return raw.map((activity) => ({
    activityType: activity.activityType?.name ?? 'unknown',
    activityId: activity.activityId ?? '',
    attempt: activity.attempt ?? 1,
    state: isStarted(activity.state) ? 'started' : 'scheduled',
  }));
}

function isStarted(state) {
  return state === 2 || state === 'Started' || String(state ?? '').endsWith('STATE_STARTED');
}

function waitingForWorker(description) {
  const raw = description?.raw ?? {};
  const activities = raw.pendingActivities ?? [];
  if (activities.some((activity) => isStarted(activity.state))) return false;
  const task = raw.pendingWorkflowTask;
  if (task && isStarted(task.state)) return false;
  return Boolean(task) || activities.length > 0;
}

async function failureMessage(handle, execution) {
  try {
    await withDeadline(handle.result(), DESCRIBE_TIMEOUT_MS, 'Temporal Cloud');
  } catch (err) {
    let current = err;
    let deepest = err;
    for (let depth = 0; current instanceof Error && depth < 6; depth++) {
      if (current instanceof ApplicationFailure && current.type === BLOCKED_TARGET) return current.message;
      deepest = current;
      current = current.cause;
    }
    logFailure('result', deepest);
  }
  return `the audit ended ${execution}`;
}

function noSuchAudit(workflowId) {
  return new Error(
    `No audit with workflow ID "${workflowId}". Start one with the deep_audit tool; an ID is ` +
      "only valid for as long as Temporal keeps that run's history.",
  );
}

async function finishedState(handle) {
  try {
    const result = await withDeadline(handle.result(), DESCRIBE_TIMEOUT_MS, 'Temporal Cloud');
    return result && { url: result.target?.origin, phase: 'complete', note: 'audit complete', result };
  } catch {
    return undefined;
  }
}

async function readState(workflowId, clientFor = getClient) {
  if (!isAuditTaskId(workflowId)) throw noSuchAudit(workflowId);
  const client = await clientFor();
  const handle = client.workflow.getHandle(workflowId);

  let description;
  try {
    description = await withDeadline(handle.describe(), DESCRIBE_TIMEOUT_MS, 'Temporal Cloud');
  } catch (err) {
    if (err instanceof WorkflowNotFoundError) throw noSuchAudit(workflowId);
    throw failureFor('describe', err, READ_FAILED);
  }
  if (description.type !== AUDIT_WORKFLOW_TYPE) throw noSuchAudit(workflowId);

  let state;
  let queryError;
  try {
    state = await withDeadline(handle.query(AUDIT_STATE_QUERY), QUERY_TIMEOUT_MS, 'the audit worker');
  } catch (err) {
    logFailure('query', err);
    queryError = QUERY_FAILED;
  }
  if (!state && description.status.name === 'COMPLETED') state = await finishedState(handle);

  return { client, handle, description, state, queryError };
}

/**
 * @param {{ note?: string, queued: boolean, done: boolean, queryError?: string }} input
 * @returns {string}
 */
export function statusNote({ note, queued, done, queryError }) {
  if (note) return queued ? `queued behind another audit: ${note}` : note;
  if (queued) return 'queued — the audit is started and durable, and no worker has picked it up yet';
  if (done) return queryError ?? 'no state — the run may have ended before it reported any';
  return (
    'running — a worker has this audit in hand and was too busy to answer the progress query in ' +
    'time. Rendering a page occupies the worker, so this is normal mid-audit.'
  );
}

async function readStatus(workflowId, clientFor) {
  return statusFrom(workflowId, await readState(workflowId, clientFor));
}

async function statusFrom(workflowId, { client, handle, description, state, queryError }) {
  const execution = description.status.name;
  const done = execution !== 'RUNNING';
  const succeeded = execution === 'COMPLETED';
  const startedAt = description.startTime;
  const pending = pendingFrom(description);

  const queued = !done && waitingForWorker(description);

  const status = {
    workflowId,
    url: state?.url ?? 'unknown',
    tier: 'deep',
    execution,
    phase: state?.phase ?? 'unknown',
    note: statusNote({ note: state?.note, queued, done, queryError }),
    done,
    succeeded,
    queued,
    ...(startedAt ? { startedAt: startedAt.toISOString() } : {}),
    ...(description.closeTime ? { finishedAt: description.closeTime.toISOString() } : {}),
    ...(state?.progress ? { progress: state.progress } : {}),
    ...(pending.length > 0 ? { pending } : {}),
    ...(state?.result?.integrity ? { integrity: state.result.integrity } : {}),
  };

  if (queued) {
    const position = await queuePositionFor(client, workflowId, startedAt);
    if (position !== undefined) status.queuePosition = position;
  }
  if (done && !succeeded) {
    status.error = await failureMessage(handle, execution);
  }
  return status;
}

/**
 * @param {string} workflowId
 * @returns {Promise<{ status: object, result?: object }>}
 */
export async function readAuditSnapshot(workflowId) {
  return snapshotWith(getClient, workflowId);
}

async function snapshotWith(clientFor, workflowId) {
  const reading = await readState(workflowId, clientFor);
  const status = await statusFrom(workflowId, reading);
  return reading.state?.result ? { status, result: reading.state.result } : { status };
}

async function readReport(workflowId, clientFor) {
  const { handle, description, state } = await readState(workflowId, clientFor);
  if (state?.result) return state.result;

  const execution = description.status.name;
  if (execution === 'RUNNING') {
    const where =
      state?.note ?? 'queued — the audit is durable and no worker has picked it up yet';
    throw new Error(
      `Audit ${workflowId} is still running (${where}). Call get_audit with view "status" again ` +
        'in a few seconds.',
    );
  }
  throw new Error(
    `Audit ${workflowId} produced no report: ${await failureMessage(handle, execution)}.`,
  );
}

/**
 * @param {string} workflowId
 * @param {'status' | 'report' | 'summary'} view
 * @param {(audit: any) => string} renderSummary
 */
export async function readAuditView(workflowId, view, renderSummary) {
  return viewWith(getClient, workflowId, view, renderSummary);
}

async function viewWith(clientFor, workflowId, view, renderSummary) {
  if (view === 'status') {
    return `${JSON.stringify(await readStatus(workflowId, clientFor), null, 2)}\n`;
  }
  const result = await readReport(workflowId, clientFor);
  return view === 'summary'
    ? `${renderSummary(result)}\n`
    : `${JSON.stringify(result, null, 2)}\n`;
}

export function createAuditReadersForTests(clientFor) {
  return {
    readAuditSnapshot: (workflowId) => snapshotWith(clientFor, workflowId),
    readAuditView: (workflowId, view, renderSummary) =>
      viewWith(clientFor, workflowId, view, renderSummary),
  };
}
