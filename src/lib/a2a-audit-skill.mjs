import {
  AGENT_CARD_URL,
  ERROR_CODES,
  badRequest,
  errorInfo,
  logDetailOf,
  contextIdForTask,
  statusMessageIdFor,
  errorResponse,
  textPartsOf,
} from './a2a-rpc.mjs';
import { isAuditTaskId } from './audit-task-id.mjs';
import { isConsultantTaskId } from './consultant-task-id.mjs';

export const ASK_SKILL_ID = 'ask-about-site';
export const AUDIT_SKILL_ID = 'audit-a-site';
export const CONSULTANT_SKILL_ID = 'consult-on-a-site';
export const SKILL_IDS = Object.freeze([CONSULTANT_SKILL_ID, AUDIT_SKILL_ID, ASK_SKILL_ID]);

export const GET_TASK_METHOD = 'GetTask';
export const LEGACY_GET_TASK_METHODS = Object.freeze(['tasks/get']);

export { isAuditTaskId };

const AUDIT_VERBS = [
  'audit', 'audits', 'audited', 'auditing', 'agent-readiness', 'agent readiness', 'scan', 'scans',
];

const DEEP_WORDS = ['deep', 'deeper', 'lighthouse', 'axe', 'rendered', 'browser', 'thorough'];

const FILE_EXTENSIONS = new Set([
  'md', 'mdx', 'txt', 'json', 'xml', 'yaml', 'yml', 'html', 'htm', 'css', 'js', 'mjs', 'cjs', 'ts',
  'tsx', 'jsx', 'csv', 'pdf', 'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'ico', 'woff2', 'zip',
]);

const HOST_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?::\d{2,5})?(?:\/\S*)?$/i;

const OPENING_PUNCTUATION = '(\'"`<[{';

const CLOSING_PUNCTUATION = ')\'"`>]}.,;:!?';

function withoutPunctuationAround(token) {
  let start = 0;
  let end = token.length;
  while (start < end && OPENING_PUNCTUATION.includes(token[start])) start += 1;
  while (end > start && CLOSING_PUNCTUATION.includes(token[end - 1])) end -= 1;
  return token.slice(start, end);
}

function tokenize(text) {
  return String(text ?? '')
    .split(/[\s,;]+/)
    .map(withoutPunctuationAround)
    .filter(Boolean);
}

export function targetIn(text) {
  const tokens = tokenize(text);
  const explicit = tokens.find((token) => /^https?:\/\/\S+$/i.test(token));
  if (explicit) return explicit;
  for (const token of tokens) {
    if (!HOST_PATTERN.test(token)) continue;
    const host = token.split(/[/:]/)[0];
    const last = host.split('.').pop().toLowerCase();
    if (last.length < 2 || !/^[a-z]+$/.test(last) || FILE_EXTENSIONS.has(last)) continue;
    return token;
  }
  return null;
}

function firstTargetIn(message, text) {
  for (const part of textPartsOf(message)) {
    const target = targetIn(part);
    if (target) return target;
  }
  return targetIn(text);
}

function mentions(padded, words) {
  return words.some((word) => padded.includes(` ${word} `));
}

/**
 * @param {object} params
 * @param {string} text
 * @param {{ model?: boolean }} [options]
 * @returns {{ skill: string, tier?: 'fast' | 'deep', target?: string | null, explicit: boolean }}
 */
export function routeMessage(params, text, { model = false } = {}) {
  const metadata = { ...(params?.metadata ?? {}), ...(params?.message?.metadata ?? {}) };
  const named = typeof metadata.skill === 'string' ? metadata.skill : null;
  if (named === CONSULTANT_SKILL_ID || isConsultantTaskId(params?.message?.taskId)) {
    return { skill: CONSULTANT_SKILL_ID, explicit: true };
  }
  const padded = ` ${String(text ?? '').toLowerCase().replace(/[^a-z0-9.+:/-]+/g, ' ')} `;
  const tierNamed = metadata.tier === 'deep' || metadata.tier === 'fast' ? metadata.tier : null;

  if (named === AUDIT_SKILL_ID) {
    return {
      skill: AUDIT_SKILL_ID,
      tier: tierNamed ?? (mentions(padded, DEEP_WORDS) ? 'deep' : 'fast'),
      target: typeof metadata.target === 'string' ? metadata.target : firstTargetIn(params?.message, text),
      explicit: true,
    };
  }
  if (named === ASK_SKILL_ID) return { skill: ASK_SKILL_ID, explicit: true };
  if (model) return { skill: CONSULTANT_SKILL_ID, explicit: false };

  const target = firstTargetIn(params?.message, text);
  if (target && mentions(padded, AUDIT_VERBS)) {
    return {
      skill: AUDIT_SKILL_ID,
      tier: tierNamed ?? (mentions(padded, DEEP_WORDS) ? 'deep' : 'fast'),
      target,
      explicit: false,
    };
  }
  return { skill: ASK_SKILL_ID, explicit: false };
}

export const TASK_STATES = Object.freeze({
  submitted: { current: 'TASK_STATE_SUBMITTED', legacy: 'submitted' },
  working: { current: 'TASK_STATE_WORKING', legacy: 'working' },
  completed: { current: 'TASK_STATE_COMPLETED', legacy: 'completed' },
  failed: { current: 'TASK_STATE_FAILED', legacy: 'failed' },
  canceled: { current: 'TASK_STATE_CANCELED', legacy: 'canceled' },
});

function textPart(text, legacy, mediaType = 'text/markdown') {
  return legacy ? { kind: 'text', text } : { text, mediaType };
}

function dataPart(data, legacy) {
  return legacy ? { kind: 'data', data } : { data, mediaType: 'application/json' };
}

function agentMessage({ text, messageId, contextId, taskId, legacy, parts }) {
  const body = parts ?? [textPart(text, legacy, 'text/plain')];
  return legacy
    ? {
        kind: 'message',
        messageId,
        role: 'agent',
        contextId,
        ...(taskId ? { taskId } : {}),
        parts: body,
      }
    : {
        role: 'ROLE_AGENT',
        messageId,
        contextId,
        ...(taskId ? { taskId } : {}),
        parts: body,
      };
}

/** @param {string} execution */
export function isCancelled(execution) {
  return execution === 'CANCELLED' || execution === 'CANCELED';
}

export function taskStateFor(status, hasReport) {
  if (!status.done) return status.queued ? 'submitted' : 'working';
  if (status.succeeded) return hasReport ? 'completed' : 'failed';
  return isCancelled(status.execution) || status.execution === 'TERMINATED'
    ? 'canceled'
    : 'failed';
}

function statusText(status, state) {
  if (state === 'completed') return `The audit of ${status.url} finished. The report is attached.`;
  if (state === 'failed' || state === 'canceled') {
    return status.error ?? `The audit of ${status.url} ended without a report (${status.execution}).`;
  }
  const position = status.queuePosition === undefined ? '' : ` Position ${status.queuePosition}.`;
  return `${status.note}${position}`;
}

/**
 * @param {{ status: object, result?: object }} snapshot
 * @param {{ legacy: boolean, now: () => string, renderSummary: (audit: object) => string }} context
 */
export function taskFrom(snapshot, { legacy, now, renderSummary }) {
  const { status, result } = snapshot;
  const taskId = status.workflowId;
  const contextId = contextIdForTask(taskId);
  const state = taskStateFor(status, Boolean(result));
  const spelling = TASK_STATES[state][legacy ? 'legacy' : 'current'];
  const text = statusText(status, state);
  const timestamp = status.done ? status.finishedAt : now();

  const task = {
    ...(legacy ? { kind: 'task' } : {}),
    id: taskId,
    contextId,
    status: {
      state: spelling,
      message: agentMessage({
        text,
        messageId: statusMessageIdFor(taskId, text),
        contextId,
        taskId,
        legacy,
      }),
      ...(timestamp ? { timestamp } : {}),
    },
    metadata: {
      skill: AUDIT_SKILL_ID,
      tier: 'deep',
      target: status.url,
      workflowId: taskId,
      execution: status.execution,
      ...(status.queuePosition === undefined ? {} : { queuePosition: status.queuePosition }),
      ...(status.progress ? { progress: status.progress } : {}),
      ...(status.pending ? { pending: status.pending } : {}),
      ...(status.integrity ? { integrity: status.integrity } : {}),
    },
  };

  if (state === 'completed') {
    task.artifacts = [
      {
        artifactId: `${taskId}-report`,
        name: 'agent-readiness-report',
        description:
          `The agent-readiness audit of ${status.url}, deep tier: the HTTP-level checks plus ` +
          'Lighthouse per-axis scores and axe-core violation counts from the rendered pages. ' +
          'The first part is the report as markdown; the second is the same report as its ' +
          'canonical JSON.',
        parts: [textPart(renderSummary(result), legacy), dataPart(result, legacy)],
      },
    ];
  }

  return task;
}

export function fastMessageFrom(audit, { contextId, legacy, newId, renderSummary }) {
  return agentMessage({
    messageId: newId(),
    contextId,
    legacy,
    parts: [textPart(renderSummary(audit), legacy), dataPart(audit, legacy)],
  });
}

function sendMessageResult(id, payload, legacy, key) {
  return { jsonrpc: '2.0', id, result: legacy ? payload : { [key]: payload } };
}

function rateLimited(id, tier, verdict) {
  return errorResponse(
    id,
    ERROR_CODES.serverError,
    `Rate limited: ${verdict.reason}. Try again in ${verdict.retryAfterSeconds} seconds. ` +
      'This budget is shared with the MCP endpoint at https://www.mattpyle.com/mcp; a deep audit ' +
      'started on either protocol spends the same slot.',
    [
      errorInfo('RATE_LIMITED', {
        tier,
        scope: verdict.scope,
        retryAfterSeconds: String(verdict.retryAfterSeconds),
        ...(verdict.limit === undefined ? {} : { limit: String(verdict.limit) }),
      }),
    ]
  );
}

async function reusedTask(workflowId, origin, context, audit) {
  let snapshot;
  try {
    snapshot = await audit.readTask(workflowId);
  } catch {
    snapshot = {
      status: {
        workflowId,
        url: origin,
        execution: 'RUNNING',
        done: false,
        succeeded: false,
        queued: false,
        note:
          `an audit of ${origin} from your network already started today, so no new audit ` +
          `started. Poll GetTask with id "${workflowId}" until the state is TASK_STATE_COMPLETED.`,
      },
    };
  }
  const task = taskFrom(snapshot, context);
  task.metadata.reused = true;
  return task;
}

/**
 * @param {{ id: string | number | null, route: object, contextId: string | null, legacy: boolean, newId: () => string, now: () => string, audit: object }} input
 * @returns {Promise<{ outcome: string, payload: object }>}
 */
export async function handleAuditMessage({ id, route, contextId, legacy, newId, now, audit }) {
  if (!route.target) {
    return {
      outcome: 'invalid-params/audit-no-target',
      payload: errorResponse(
        id,
        ERROR_CODES.invalidParams,
        'Invalid parameters. The audit skill needs a site to audit, and no hostname or URL was ' +
          'found in the message. Try "audit example.com", or "run a deep audit of ' +
          'https://example.com" for the browser-rendered tier.',
        [
          badRequest([
            {
              field: 'message.parts',
              description: 'Must name the site to audit, as a hostname or an https URL.',
            },
          ]),
        ]
      ),
    };
  }

  let origin;
  try {
    origin = audit.originFor(route.target);
  } catch (error) {
    return {
      outcome: 'invalid-params/audit-target',
      payload: errorResponse(
        id,
        ERROR_CODES.invalidParams,
        `Invalid parameters. ${error instanceof Error ? error.message : String(error)}`,
        [
          badRequest([
            { field: 'message.parts', description: 'Must name an http or https site to audit.' },
          ]),
        ]
      ),
    };
  }

  if (route.tier === 'deep' && contextId !== null) {
    return {
      outcome: 'invalid-params/audit-context',
      payload: errorResponse(
        id,
        ERROR_CODES.invalidParams,
        'Invalid parameters. A deep audit is one task that callers share, so it cannot join a conversation. ' +
          'Send the message again with no context id.',
        [badRequest([{ field: 'message.contextId', description: 'Must be absent for a deep audit.' }])]
      ),
    };
  }

  const verdict = await audit.checkLimit(route.tier);
  const attach =
    !verdict.allowed && route.tier === 'deep' && audit.overCapDeep
      ? await audit.overCapDeep(verdict, route.target)
      : null;
  if (!verdict.allowed && !attach) {
    return {
      outcome: `rate-limited/${route.tier}/${verdict.scope}`,
      payload: rateLimited(id, route.tier, verdict),
    };
  }

  if (route.tier === 'deep') {
    let started;
    try {
      started = attach ? await attach() : await audit.startDeep(origin, route.target, verdict);
    } catch (error) {
      return {
        outcome: 'audit-unavailable/deep',
        detail: logDetailOf(error),
        payload: errorResponse(
          id,
          ERROR_CODES.internal,
          `The deep audit of ${origin} could not be started. Try again in a minute. The fast tier runs in ` +
            'this function and is unaffected — ask again without the word "deep".',
          [errorInfo('DEEP_TIER_UNAVAILABLE', { origin })]
        ),
      };
    }

    const context = { legacy, now, renderSummary: audit.renderSummary };
    if (started.reused) {
      const task = await reusedTask(started.workflowId, origin, context, audit);
      return {
        outcome: 'ok/audit-deep-reused',
        payload: sendMessageResult(id, task, legacy, 'task'),
      };
    }

    const task = taskFrom(
      {
        status: {
          workflowId: started.workflowId,
          url: origin,
          execution: 'RUNNING',
          done: false,
          succeeded: false,
          queued: true,
          note:
            `accepted — the audit of ${origin} is durable and starting. Poll GetTask with id ` +
            `"${started.workflowId}" until the state is TASK_STATE_COMPLETED; expect a few minutes.`,
        },
      },
      context
    );

    return {
      outcome: 'ok/audit-deep',
      payload: sendMessageResult(id, task, legacy, 'task'),
    };
  }

  let report;
  try {
    report = await audit.runFast(route.target);
  } catch (error) {
    return {
      outcome: 'audit-failed/fast',
      detail: logDetailOf(error),
      payload: errorResponse(
        id,
        ERROR_CODES.internal,
        fastFailureText(origin, error),
        [errorInfo('AUDIT_FAILED', { origin })]
      ),
    };
  }

  const message = fastMessageFrom(report, {
    contextId: contextId ?? newId(),
    legacy,
    newId,
    renderSummary: audit.renderSummary,
  });
  return { outcome: 'ok/audit-fast', payload: sendMessageResult(id, message, legacy, 'message') };
}

const REASONS_FOR_THE_CALLER = ['BlockedTargetError', 'BudgetExhaustedError'];

function fastFailureText(origin, error) {
  const reason =
    error instanceof Error && REASONS_FOR_THE_CALLER.includes(error.name) ? `: ${error.message}` : '';
  return `The fast audit of ${origin} did not finish${reason}. Try again in a minute.`;
}

/**
 * @param {{ id: string | number | null, params: object, legacy: boolean, contextId: string, newId: () => string, now: () => string, audit: object }} input
 */
export async function handleGetTask({ id, params, legacy, now, audit }) {
  const taskId = params?.id;
  if (typeof taskId !== 'string' || taskId.trim() === '') {
    return {
      outcome: 'invalid-params/task-id',
      payload: errorResponse(
        id,
        ERROR_CODES.invalidParams,
        `Invalid parameters. ${GET_TASK_METHOD} takes the task's id, which is the id returned by ` +
          'the audit skill, e.g. {"id":"steward-audit-example.com-deep-1a2b3c4d"}.',
        [badRequest([{ field: 'id', description: 'Must be a non-empty task id string.' }])]
      ),
    };
  }

  if (!isAuditTaskId(taskId)) {
    return {
      outcome: 'task-not-found/malformed',
      payload: taskNotFound(id, taskId),
    };
  }

  let snapshot;
  try {
    snapshot = await audit.readTask(taskId);
  } catch (error) {
    if (/no audit with workflow id/i.test(error instanceof Error ? error.message : String(error))) {
      return { outcome: 'task-not-found/unknown', payload: taskNotFound(id, taskId) };
    }
    return {
      outcome: 'task-unreadable',
      detail: logDetailOf(error),
      payload: errorResponse(
        id,
        ERROR_CODES.internal,
        `Task "${taskId}" could not be read. The audit may still be running; read the task again in a minute.`,
        [errorInfo('TASK_UNREADABLE', { taskId })]
      ),
    };
  }

  const task = taskFrom(snapshot, {
    legacy,
    now,
    renderSummary: audit.renderSummary,
  });

  return { outcome: `ok/task/${taskStateFor(snapshot.status, Boolean(snapshot.result))}`, payload: { jsonrpc: '2.0', id, result: task } };
}

function taskNotFound(id, taskId) {
  return errorResponse(
    id,
    ERROR_CODES.taskNotFound,
    `No task with id "${taskId}". Task ids on this endpoint are the ids the audit skill returns, ` +
      'and one is only valid for as long as Temporal keeps that run\'s history. Start an audit ' +
      `with SendMessage, e.g. "run a deep audit of example.com"; the Agent Card at ${AGENT_CARD_URL} ` +
      'describes both skills.',
    [errorInfo('TASK_NOT_FOUND', { taskId })]
  );
}
