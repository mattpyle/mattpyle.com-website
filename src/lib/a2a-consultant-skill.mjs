import {
  AGENT_CARD_URL,
  ERROR_CODES,
  badRequest,
  errorInfo,
  logDetailOf,
  errorResponse,
  statusMessageIdFor,
  textPartsOf,
} from './a2a-rpc.mjs';
import { MAX_CONTEXT_ID_CHARS, retryIdOf, sessionIdForContext, updateIdFor } from './a2a-retry.mjs';
import { ASK_SKILL_ID, AUDIT_SKILL_ID, CONSULTANT_SKILL_ID, isCancelled } from './a2a-audit-skill.mjs';
import {
  consultantTaskIdFor,
  consultantTurnTaskId,
  isConsultantTaskId,
  parseConsultantTaskId,
} from './consultant-task-id.mjs';

export { CONSULTANT_SKILL_ID };

export const CANCEL_TASK_METHOD = 'CancelTask';
export const LEGACY_CANCEL_TASK_METHODS = Object.freeze(['tasks/cancel']);

export { isConsultantTaskId };

export const AUDIT_PLAN_SCHEMA_URL = 'https://www.mattpyle.com/a2a/audit-plan.v1.json';

export const WAIT_BUDGET_MS = 40_000;

export const WAIT_INTERVAL_MS = 750;

export const WORKER_BUDGET_MS = 6_000;

const STATES = Object.freeze({
  submitted: { current: 'TASK_STATE_SUBMITTED', legacy: 'submitted' },
  working: { current: 'TASK_STATE_WORKING', legacy: 'working' },
  input_required: { current: 'TASK_STATE_INPUT_REQUIRED', legacy: 'input-required' },
  completed: { current: 'TASK_STATE_COMPLETED', legacy: 'completed' },
  canceled: { current: 'TASK_STATE_CANCELED', legacy: 'canceled' },
  failed: { current: 'TASK_STATE_FAILED', legacy: 'failed' },
});

const MODEL_UNAVAILABLE = 'model:unavailable';

const TERMINAL = new Set(['completed', 'canceled', 'failed']);
const RUNNING = new Set(['working', 'submitted']);

const APPROVE_WORDS = new Set(['yes', 'y', 'approve', 'approved', 'ok', 'go ahead']);
const REFUSE_WORDS = new Set(['no', 'n', 'refuse', 'refused', 'decline', 'declined', 'deny']);

const WORKING_TEXT = 'Steward is working on your message.';
const SUBMITTED_TEXT = "The session is started and durable, and waiting for Steward's worker.";
const CANCELED_TEXT = 'The session was canceled.';
const FAILED_TEXT = 'The session failed before this turn was answered.';
const UNANSWERED_TEXT = 'The session ended before this turn was answered.';
const NOT_KEPT_TEXT =
  'This turn was answered. Its text is not kept for this session; the latest answer is on the ' +
  "session's latest task.";

export function approvalFrom(params, text) {
  const metadata = { ...(params?.metadata ?? {}), ...(params?.message?.metadata ?? {}) };
  if (typeof metadata.approve === 'boolean') return metadata.approve;
  const word = String(textPartsOf(params?.message).at(-1) ?? text ?? '').trim().toLowerCase().replace(/[.!]+$/, '');
  if (APPROVE_WORDS.has(word)) return true;
  if (REFUSE_WORDS.has(word)) return false;
  return null;
}

export function wantsImmediateReturn(params) {
  const configuration = params?.configuration;
  if (!configuration || typeof configuration !== 'object') return false;
  return configuration.returnImmediately === true || configuration.blocking === false;
}

const TYPES = Object.freeze({ text: /^(text(\/.*)?|\*\/\*)$/, data: /^(application\/(json|\*)|\*\/\*)$/ });

/** @returns {{ text: boolean, data: boolean }} */
export function acceptedPartsFrom(params) {
  const modes = params?.configuration?.acceptedOutputModes;
  const named = (Array.isArray(modes) ? modes : [])
    .filter((mode) => typeof mode === 'string')
    .map((mode) => mode.split(';')[0].trim().toLowerCase());
  if (named.length === 0) return { text: true, data: true };
  return { text: named.some((mode) => TYPES.text.test(mode)), data: named.some((mode) => TYPES.data.test(mode)) };
}

/**
 * @typedef {{ execution: string, contextId?: string, firstMessageId?: string, status: object | null, session: object | null, cancelRequested?: boolean, neverTaken?: boolean }} Reading
 */

/** @param {Reading} reading */
function isUnreadable({ execution, status, session, neverTaken }) {
  return !neverTaken && (!session || (execution === 'RUNNING' && !status));
}

/** @param {Reading} reading */
function stillAnswering({ execution, status, session }) {
  return (
    execution === 'RUNNING' &&
    !status?.close_reason &&
    status?.turn_active === true &&
    !repliesOf(session).some((reply) => reply.turn === session.turns)
  );
}

/**
 * @param {Reading} reading
 * @returns {{ state: keyof typeof STATES, text: string, awaiting?: string, ended?: string, toolId?: string, turn?: number }}
 */
export function consultantStateFor(reading) {
  const { execution, status, session } = reading;
  const last = session?.lastReply ?? null;
  const lastText = last?.text ?? '';
  const turn = last?.turn;

  if (isCancelled(execution) || (execution === 'RUNNING' && reading.cancelRequested)) {
    return { state: 'canceled', text: lastText || CANCELED_TEXT, turn };
  }
  if (execution === 'FAILED' || execution === 'TIMED_OUT' || execution === 'TERMINATED') {
    return { state: 'failed', text: lastText || `The session ended ${execution}.`, ended: execution.toLowerCase(), turn };
  }

  if (session?.ended?.reason === MODEL_UNAVAILABLE) {
    return { state: 'failed', text: lastText || FAILED_TEXT, ended: session.ended.reason, turn: session.ended.turn };
  }
  if (session?.ended && !stillAnswering(reading)) {
    return { state: 'completed', text: lastText || 'The session has ended.', ended: session.ended.reason, turn };
  }
  const closeReason = status?.close_reason ?? null;
  if (execution !== 'RUNNING' || closeReason) {
    if (closeReason === 'idle_timeout_expired') {
      return { state: 'completed', text: lastText || 'The session closed after sitting idle.', ended: 'idle', turn };
    }
    if (closeReason === 'requested') return { state: 'canceled', text: lastText || 'The session was closed.', turn };
    return { state: 'completed', text: lastText || 'The session has closed.', ended: 'closed', turn };
  }

  if (!status) return { state: 'submitted', text: SUBMITTED_TEXT };
  const question = status.pending_callbacks?.[0];
  if (question) {
    return {
      state: 'input_required',
      awaiting: 'answer',
      text: String(question.tool_input?.question ?? 'Steward has a question.'),
      toolId: question.tool_id,
      turn,
    };
  }
  const approval = status.pending_approvals?.[0];
  if (approval) {
    const url = typeof approval.tool_input?.url === 'string' ? approval.tool_input.url : 'the site';
    return {
      state: 'input_required',
      awaiting: 'approval',
      text:
        `Steward asks to run a deep audit of ${url}: pages rendered in a real browser, which ` +
        'takes minutes. Reply "yes" to approve it or "no" to refuse.',
      toolId: approval.tool_id,
      turn,
    };
  }
  if (status.turn_active || (status.pending_turns?.length ?? 0) > 0 || !last) {
    return { state: 'working', text: WORKING_TEXT, turn };
  }
  return { state: 'input_required', awaiting: 'message', text: lastText, turn };
}

function repliesOf(session) {
  if (Array.isArray(session?.replies)) return session.replies;
  return session?.lastReply ? [session.lastReply] : [];
}

function answerIn({ text, plans }) {
  return { text: '', answer: text, ...(Array.isArray(plans) && plans.length > 0 ? { plans } : {}) };
}

function latestTurnOf(session) {
  return typeof session?.turns === 'number' ? session.turns : null;
}

function hasTurnEvidence(reading) {
  return Boolean(reading.status) && latestTurnOf(reading.session) !== null;
}

/**
 * @param {Reading} reading
 * @param {number | null} turn
 * @param {{ sent?: boolean }} [options]
 * @returns {{ state: keyof typeof STATES, turn: number | null, text: string, answer?: string, plans?: object[], awaiting?: string, ended?: string, closed?: boolean, toolId?: string } | null}
 */
export function consultantTurnFor(reading, turn, { sent = false } = {}) {
  const whole = consultantStateFor(reading);
  const latest = latestTurnOf(reading.session);
  const replies = repliesOf(reading.session);
  const replyFor = (n) => replies.find((reply) => reply.turn === n) ?? null;
  const closed = TERMINAL.has(whole.state);
  const shared = { ...(whole.ended ? { ended: whole.ended } : {}), ...(closed ? { closed: true } : {}) };

  const nextPending =
    !closed && RUNNING.has(whole.state) && (!latest || replyFor(latest) !== null);
  const asked = turn ?? (nextPending ? (latest ?? 0) + 1 : Math.max(latest ?? 0, 1));
  const unanswered = () => {
    if (whole.state === 'canceled') return { state: 'canceled', turn: asked, text: CANCELED_TEXT, ...shared };
    return { state: 'failed', turn: asked, text: whole.state === 'failed' ? FAILED_TEXT : UNANSWERED_TEXT, ...shared };
  };

  if (reading.neverTaken) {
    if (asked !== 1) return null;
    return closed ? unanswered() : { ...whole, turn: asked };
  }
  if (latest === null) {
    if (whole.state === 'input_required' && whole.awaiting === 'message') {
      return { state: 'completed', turn: turn ?? whole.turn ?? null, text: '', answer: whole.text, ...shared };
    }
    return { ...whole, turn: turn ?? whole.turn ?? null, ...shared };
  }

  if (asked > latest) {
    const accepted = Math.max(latest + (reading.status?.pending_turns?.length ?? 0), 1);
    if (closed) return asked <= accepted ? unanswered() : null;
    return asked === latest + 1 && (nextPending || sent) ? { state: 'working', turn: asked, text: WORKING_TEXT } : null;
  }

  const reply = replyFor(asked);
  if (asked < latest) {
    return reply
      ? { state: 'completed', turn: asked, ...answerIn(reply), ...shared }
      : { state: 'completed', turn: asked, text: NOT_KEPT_TEXT, ...shared };
  }

  if (whole.ended === MODEL_UNAVAILABLE && asked === whole.turn) {
    return { state: 'failed', turn: asked, text: reply?.text ?? FAILED_TEXT, ...shared };
  }
  if (reply) return { state: 'completed', turn: asked, ...answerIn(reply), ...shared };
  if (whole.state === 'input_required' && whole.awaiting === 'message') {
    return { state: 'completed', turn: asked, text: NOT_KEPT_TEXT, ...shared };
  }
  if (closed) return unanswered();
  return { ...whole, turn: asked, ...shared };
}

function textPart(text, legacy) {
  return legacy ? { kind: 'text', text } : { text, mediaType: 'text/markdown' };
}

function planPart(plans, legacy) {
  const data = { schema: AUDIT_PLAN_SCHEMA_URL, plans };
  return legacy ? { kind: 'data', data } : { data, mediaType: 'application/json' };
}

function answerArtifact(taskId, { answer, plans }, legacy, accepted) {
  const withPlan = plans !== undefined && accepted.data;
  const withText = accepted.text || !withPlan;
  return {
    artifactId: `${taskId}-answer`,
    name: 'answer',
    description: [withText && "Steward's answer to this turn, as markdown.", withPlan && 'The plan of what to fix, as JSON.'].filter(Boolean).join(' '),
    parts: [...(withText ? [textPart(answer, legacy)] : []), ...(withPlan ? [planPart(plans, legacy)] : [])],
  };
}

/**
 * @param {string} taskId
 * @param {string} sessionId
 * @param {any} view
 * @param {{ contextId?: string, legacy: boolean, now: () => string, accepted?: { text: boolean, data: boolean } }} shape
 */
export function consultantTaskFrom(taskId, sessionId, view, { contextId = sessionId, legacy, now, accepted = { text: true, data: true } }) {
  const status = {
    state: STATES[view.state][legacy ? 'legacy' : 'current'],
    ...(TERMINAL.has(view.state) ? {} : { timestamp: now() }),
  };
  if (view.text) {
    status.message = {
      ...(legacy ? { kind: 'message', role: 'agent' } : { role: 'ROLE_AGENT' }),
      messageId: statusMessageIdFor(taskId, view.text),
      contextId,
      taskId,
      parts: [textPart(view.text, legacy)],
    };
  }
  return {
    ...(legacy ? { kind: 'task' } : {}),
    id: taskId,
    contextId,
    status,
    ...(view.answer === undefined
      ? {}
      : { artifacts: [answerArtifact(taskId, view, legacy, accepted)] }),
    metadata: {
      skill: CONSULTANT_SKILL_ID,
      workflowId: sessionId,
      ...(view.turn === null || view.turn === undefined ? {} : { turn: view.turn }),
      ...(view.awaiting ? { awaiting: view.awaiting } : {}),
      ...(view.ended ? { ended: view.ended } : {}),
      ...(view.closed ? { session: 'closed' } : {}),
    },
  };
}

function taskNotFound(id, taskId) {
  return errorResponse(
    id,
    ERROR_CODES.taskNotFound,
    `No task with id "${taskId}". A Steward task's id is the one SendMessage returned for that turn, ` +
      `and it is valid while Temporal keeps the session's history. Start a session by sending ` +
      `SendMessage with a line of text and no task id or context id; the Agent Card at ` +
      `${AGENT_CARD_URL} describes every skill.`,
    [errorInfo('TASK_NOT_FOUND', { taskId })]
  );
}

export const UNAVAILABLE_TEXT = 'Steward could not be reached just now. Try again in a minute.';

export const UNAVAILABLE_TASK_TEXT =
  "Steward could not be reached just now. Poll GetTask with this task's id to see where " +
  'the session stands before you send the message again.';

export const CLOSED_UNREADABLE_TEXT =
  'The session has closed, and its answer cannot be read right now. Try GetTask again later. If that ' +
  'keeps failing, send the message again with no context id and no task id to start a new session.';

export const CANCEL_SENT_TEXT =
  'The session is being canceled, but this task cannot be read right now. Poll GetTask with its id to ' +
  'see how it ended.';

const maybeStartedText = (taskId) =>
  `Steward could not be reached just now, and your message may have arrived. Poll GetTask with id "${taskId}". ` +
  'If there is no such task, send the message again.';

function unavailable(id, error, taskId, outcome, text = taskId ? UNAVAILABLE_TASK_TEXT : UNAVAILABLE_TEXT) {
  return {
    outcome,
    detail: logDetailOf(error),
    payload: errorResponse(id, ERROR_CODES.internal, text, [
      errorInfo('CONSULTANT_UNAVAILABLE', taskId ? { taskId } : undefined),
    ]),
  };
}

function unreadable(id, taskId, reading) {
  return unavailable(
    id,
    new Error(reading.queryError ?? 'the session could not be read'),
    taskId,
    'consultant-unavailable/query',
    reading.execution === 'RUNNING' ? UNAVAILABLE_TASK_TEXT : CLOSED_UNREADABLE_TEXT
  );
}

function wrapTask(id, task, legacy, inSendMessage) {
  return { jsonrpc: '2.0', id, result: inSendMessage && !legacy ? { task } : task };
}

const NO_SESSION = 'task-not-found/unknown';

async function readOrRefuse(id, named, sessionId, engine) {
  if (sessionId === null) return { refusal: { outcome: 'task-not-found/malformed', payload: taskNotFound(id, named) } };
  try {
    return { reading: await engine.read(sessionId) };
  } catch (error) {
    if (error?.name === 'ConsultantNotFound') {
      return { refusal: { outcome: NO_SESSION, payload: taskNotFound(id, named) } };
    }
    return { refusal: unavailable(id, error, named, 'consultant-unavailable/read') };
  }
}

/**
 * @param {{ sessionId: string, turn: number }} delivered
 */
async function* turnViews(engine, { sessionId, turn }, { deadline, clock }) {
  const workerDeadline = clock.now() + WORKER_BUDGET_MS;
  for (;;) {
    const left = deadline - clock.now();
    if (left <= 0) return;
    const reading = await engine.read(sessionId, { within: left }).catch(() => null);
    const view = reading && !isUnreadable(reading) ? consultantTurnFor(reading, turn, { sent: true }) : null;
    yield view;
    if (view && !RUNNING.has(view.state)) return;
    if (view?.state === 'submitted' && clock.now() >= workerDeadline) return;
    if (deadline - clock.now() <= WAIT_INTERVAL_MS) return;
    await clock.sleep(WAIT_INTERVAL_MS);
  }
}

const REAL_CLOCK = Object.freeze({
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
});

/**
 * @returns {Promise<{ refusal: { outcome: string, payload: object, detail?: string } } | { sessionId: string, contextId: string, turn: number, turnTask: string, outcome: string }>}
 */
async function deliverMessage({ id, params, text, taskId, contextId, consultant }) {
  const namedTask = taskId === null ? null : parseConsultantTaskId(taskId);
  if (taskId !== null && namedTask === null) {
    return { refusal: { outcome: 'task-not-found/malformed', payload: taskNotFound(id, taskId) } };
  }
  const contextSession = contextId === null ? null : sessionIdForContext(contextId);
  if (contextId !== null && contextSession === null) return { refusal: unusableContext(id) };
  if (namedTask && contextSession !== null && contextSession !== namedTask.sessionId) {
    return {
      refusal: {
        outcome: 'invalid-params/other-session',
        payload: errorResponse(
          id,
          ERROR_CODES.invalidParams,
          `Invalid parameters. Task "${taskId}" belongs to another session than context id "${contextId}". ` +
            'Send one of the two, or the pair from the same reply.',
          [badRequest([{ field: 'message.contextId', description: 'Must be the context id of message.taskId.' }])]
        ),
      },
    };
  }
  const sessionId = namedTask?.sessionId ?? contextSession;
  const message = { retryId: retryIdOf(params?.message), text, contextId };
  if (sessionId === null) return startSession({ id, message, consultant });

  const attach = () =>
    continueSession({
      id,
      params,
      message,
      sessionId,
      named: taskId ?? contextId,
      taskNamed: namedTask !== null,
      namedTurn: namedTask?.turn ?? null,
      consultant,
    });
  const delivered = await attach();
  const startsHere = namedTask === null && contextId !== sessionId && delivered.refusal?.outcome === NO_SESSION;
  return startsHere ? startSession({ id, message, consultant, callers: { sessionId, attach } }) : delivered;
}

function unusableContext(id) {
  return {
    outcome: 'invalid-params/context-id',
    payload: errorResponse(
      id,
      ERROR_CODES.invalidParams,
      'Invalid parameters. message.contextId must be one that an earlier reply returned, or one of your own that is ' +
        `hard to guess: a UUID, or an id with 32 hex characters in a row, in ${MAX_CONTEXT_ID_CHARS} characters at most. ` +
        'To start a new conversation, you can also leave it out.',
      [badRequest([{ field: 'message.contextId', description: 'Must be a returned context id, or hold a UUID or 32 hex characters.' }])]
    ),
  };
}

function sessionLimit(id, verdict) {
  return {
    outcome: `rate-limited/session/${verdict.scope}`,
    payload: errorResponse(
      id,
      ERROR_CODES.serverError,
      `Rate limited: ${verdict.reason}. Try again in ${verdict.retryAfterSeconds} seconds. ` +
        'A message that names no skill starts a Steward session, and new sessions are capped per ' +
        'caller and per day. For a raw audit report with no model, call the MCP endpoint at ' +
        'https://www.mattpyle.com/mcp, or name a skill in metadata: ' +
        `{"skill":"${AUDIT_SKILL_ID}"} for an audit, or {"skill":"${ASK_SKILL_ID}"} for a ` +
        'question about this site.',
      [
        errorInfo('RATE_LIMITED', {
          tier: 'session',
          scope: verdict.scope,
          retryAfterSeconds: String(verdict.retryAfterSeconds),
          ...(verdict.limit === undefined ? {} : { limit: String(verdict.limit) }),
        }),
      ]
    ),
  };
}

async function startSession({ id, message, consultant, callers }) {
  const { engine, retries } = consultant;
  const verdict = await consultant.checkLimit();
  const uuid = message.retryId === null ? null : (retries?.sessionUuidFor(verdict, message) ?? null);
  const workflowId = callers?.sessionId ?? (uuid === null ? undefined : consultantTaskIdFor(uuid));

  const firstTurnOf = (session, outcome, evidence) => {
    const turnTask = consultantTurnTaskId(session, 1);
    consultant.onTurn?.(turnTask, evidence);
    return { sessionId: session, contextId: message.contextId ?? session, turn: 1, turnTask, outcome };
  };

  if (!verdict.allowed) {
    const known = !callers && workflowId !== undefined && retries.mayLookUp(verdict) && (await engine.exists(workflowId).catch(() => false));
    return known ? firstTurnOf(workflowId, 'ok/consultant-retry', 'server_resolved') : { refusal: sessionLimit(id, verdict) };
  }

  let started;
  try {
    started = await engine.start(message.text, {
      workflowId,
      ...(callers
        ? { contextId: message.contextId, firstMessageId: message.retryId === null ? undefined : updateIdFor(message) }
        : {}),
    });
  } catch (error) {
    const maybe = error?.maybeStarted ? consultantTurnTaskId(error.maybeStarted, 1) : undefined;
    return { refusal: unavailable(id, error, maybe, 'consultant-unavailable/start', maybe && maybeStartedText(maybe)) };
  }
  if (!started.reused) return firstTurnOf(started.workflowId, 'ok/consultant-start', 'server_issued');
  await retries?.refund(verdict);
  if (callers) return callers.attach();
  return firstTurnOf(started.workflowId, 'ok/consultant-retry', 'server_resolved');
}

function refuseState(id, outcome, text, taskId, state) {
  return {
    outcome,
    payload: errorResponse(id, ERROR_CODES.unsupportedOperation, text, [
      errorInfo('UNSUPPORTED_OPERATION', { taskId, state: STATES[state].current }),
    ]),
  };
}

async function continueSession({ id, params, message, sessionId, named, taskNamed, namedTurn, consultant }) {
  const engine = consultant.engine;
  const updateId = message.retryId === null ? undefined : updateIdFor(message);
  const [read, before] = await Promise.all([
    readOrRefuse(id, named, sessionId, engine),
    updateId === undefined ? null : engine.sentBefore(sessionId, updateId),
  ]);

  const contextId = message.contextId ?? read.reading?.contextId ?? sessionId;
  const deliveredTo = (turn, outcome) => ({ sessionId, contextId, turn, turnTask: consultantTurnTaskId(sessionId, turn), outcome });
  const latest = latestTurnOf(read.reading?.session);

  if (updateId !== undefined && read.reading?.firstMessageId === updateId) return deliveredTo(1, 'ok/consultant-retry');
  if (before !== null && (read.reading || message.contextId !== null)) {
    const turn = before.turn_number ?? namedTurn ?? latest;
    if (turn) return deliveredTo(turn, 'ok/consultant-retry');
  }
  if (read.refusal) return { refusal: read.refusal };

  const { reading } = read;
  const whole = consultantStateFor(reading);
  if (isUnreadable(reading)) {
    if (reading.execution === 'RUNNING' && !TERMINAL.has(whole.state)) return { refusal: unreadable(id, named, reading) };
  } else if (namedTurn !== null && consultantTurnFor(reading, namedTurn) === null) {
    return { refusal: { outcome: 'task-not-found/turn', payload: taskNotFound(id, named) } };
  }

  if (TERMINAL.has(whole.state)) {
    return {
      refusal: refuseState(
        id,
        `task-terminal/${whole.state}`,
        `The session "${sessionId}" has ended (${STATES[whole.state].current}) and takes no more ` +
          'messages. Send the message again with no context id and no task id to start a new session.',
        named,
        whole.state
      ),
    };
  }
  const finished = taskNamed ? consultantTurnFor(reading, namedTurn) : null;
  if (finished && TERMINAL.has(finished.state)) {
    return {
      refusal: refuseState(
        id,
        `task-finished/${finished.state}`,
        `Task "${named}" has finished (${STATES[finished.state].current}) and takes no more messages. To ` +
          `continue the conversation, send the message again with context id "${contextId}" and no task id.`,
        named,
        finished.state
      ),
    };
  }
  if (RUNNING.has(whole.state)) {
    const busy = consultantTurnTaskId(sessionId, consultantTurnFor(reading, null)?.turn ?? 1);
    return {
      refusal: refuseState(
        id,
        'task-busy',
        `The session "${sessionId}" is still working on the last message. Poll GetTask with id "${busy}" ` +
          'until it leaves TASK_STATE_WORKING, then send again.',
        busy,
        whole.state
      ),
    };
  }

  const current = Math.max(latest ?? whole.turn ?? 0, 1);
  const expected = whole.awaiting === 'message' ? (latest ?? whole.turn ?? 0) + 1 : current;

  let sent;
  let overLimit = false;
  try {
    if (whole.awaiting === 'answer') {
      sent = await engine.answer(sessionId, whole.toolId, message.text, { updateId });
    } else if (whole.awaiting === 'approval') {
      const approved = approvalFrom(params, message.text);
      if (approved === null) {
        return {
          refusal: {
            outcome: 'invalid-params/consultant-approval',
            payload: errorResponse(
              id,
              ERROR_CODES.invalidParams,
              'Invalid parameters. Steward is waiting for a yes or a no on a deep audit. Reply ' +
                '"yes" or "no", or set metadata {"approve": true} or {"approve": false}.',
              [badRequest([{ field: 'message.parts', description: 'Must be "yes" or "no".' }])]
            ),
          },
        };
      }
      const limit = approved ? await consultant.checkDeepLimit() : null;
      overLimit = limit?.allowed === false;
      sent = await engine.decide(sessionId, whole.toolId, approved && !overLimit, {
        updateId,
        reason: overLimit ? `the deep audit did not run, because ${limit.reason}` : undefined,
      });
    } else {
      sent = await engine.send(sessionId, message.text, { updateId });
    }
  } catch (error) {
    if (error?.name === 'ConsultantNotFound') {
      return { refusal: { outcome: NO_SESSION, payload: taskNotFound(id, named) } };
    }
    return { refusal: unavailable(id, error, named, 'consultant-unavailable/send') };
  }

  const turn = sent?.turn_number ?? (sent?.tool_id === undefined ? expected : (namedTurn ?? current));
  if (hasTurnEvidence(reading)) {
    consultant.onTurn?.(consultantTurnTaskId(sessionId, turn), whole.awaiting === 'message' ? 'server_issued' : 'server_resolved');
  }
  return deliveredTo(turn, `ok/consultant-reply/${whole.awaiting}${overLimit ? '-over-limit' : ''}`);
}

function runningView(delivered, state, { poll }) {
  const text = state === 'submitted' ? SUBMITTED_TEXT : WORKING_TEXT;
  return { state, turn: delivered.turn, text: poll ? `${text} Poll GetTask with id "${delivered.turnTask}".` : text };
}

/**
 * @param {{ id: any, params: object, text: string, taskId: string | null, contextId: string | null, legacy: boolean, now: () => string, consultant: { checkLimit: () => Promise<object>, checkDeepLimit: () => Promise<{ allowed: boolean, reason?: string }>, engine: object, retries?: { sessionUuidFor: (verdict: object, message: object) => string | null, mayLookUp: (verdict: object) => boolean, refund: (verdict: object) => Promise<unknown> }, startedAt?: number, clock?: { now: () => number, sleep: (ms: number) => Promise<void> } } }} input
 */
export async function handleConsultantMessage({ id, params, text, taskId, contextId, legacy, now, consultant }) {
  const clock = consultant.clock ?? REAL_CLOCK;
  const deadline = (consultant.startedAt ?? clock.now()) + WAIT_BUDGET_MS;

  const delivered = await deliverMessage({ id, params, text, taskId, contextId, consultant });
  if (delivered.refusal) return delivered.refusal;

  let state = 'working';
  let settledView = null;
  if (!wantsImmediateReturn(params)) {
    for await (const view of turnViews(consultant.engine, delivered, { deadline, clock })) {
      if (!view) continue;
      if (RUNNING.has(view.state)) state = view.state;
      else settledView = view;
    }
  }
  const view = settledView ?? runningView(delivered, state, { poll: true });
  return {
    outcome: delivered.outcome === 'ok/consultant-start' ? `${delivered.outcome}/${view.state}` : delivered.outcome,
    payload: wrapTask(
      id,
      consultantTaskFrom(delivered.turnTask, delivered.sessionId, view, {
        contextId: delivered.contextId,
        legacy,
        now,
        accepted: acceptedPartsFrom(params),
      }),
      legacy,
      true
    ),
  };
}

export async function* streamConsultantMessage({ id, params, text, taskId, contextId, now, consultant }) {
  const clock = consultant.clock ?? REAL_CLOCK;
  const signal = consultant.signal ?? { aborted: false };
  const deadline = (consultant.startedAt ?? clock.now()) + WAIT_BUDGET_MS;
  const shape = { legacy: false, now, accepted: acceptedPartsFrom(params) };
  const event = (result) => ({ jsonrpc: '2.0', id, result });

  const delivered = await deliverMessage({ id, params, text, taskId, contextId, consultant });
  if (delivered.refusal) {
    yield delivered.refusal.payload;
    return { outcome: delivered.refusal.outcome, ...(delivered.refusal.detail ? { detail: delivered.refusal.detail } : {}) };
  }
  const { sessionId, contextId: replyContext, turnTask } = delivered;
  const taskFor = (view) => consultantTaskFrom(turnTask, sessionId, view, { ...shape, contextId: replyContext });
  const statusUpdate = (view) => {
    const task = taskFor(view);
    return event({ statusUpdate: { taskId: turnTask, contextId: replyContext, status: task.status, metadata: task.metadata } });
  };

  yield event({ task: taskFor(runningView(delivered, 'working', { poll: false })) });

  let state = 'working';
  for await (const view of turnViews(consultant.engine, delivered, { deadline, clock })) {
    if (signal.aborted) return { outcome: `${delivered.outcome}/client-gone` };
    if (!view) continue;
    if (RUNNING.has(view.state)) {
      state = view.state;
      continue;
    }
    const task = taskFor(view);
    for (const artifact of task.artifacts ?? []) {
      yield event({ artifactUpdate: { taskId: turnTask, contextId: replyContext, artifact, lastChunk: true } });
    }
    yield statusUpdate(view);
    return { outcome: `${delivered.outcome}/${view.state}` };
  }

  yield statusUpdate(runningView(delivered, state, { poll: true }));
  return { outcome: `${delivered.outcome}/${state}/budget` };
}

export async function handleConsultantGetTask({ id, taskId, legacy, now, consultant }) {
  const parsed = parseConsultantTaskId(taskId);
  const read = await readOrRefuse(id, taskId, parsed?.sessionId ?? null, consultant.engine);
  if (read.refusal) return read.refusal;
  if (isUnreadable(read.reading)) return unreadable(id, taskId, read.reading);
  const view = consultantTurnFor(read.reading, parsed.turn);
  if (view === null) return { outcome: 'task-not-found/turn', payload: taskNotFound(id, taskId) };
  if (parsed.turn !== null && hasTurnEvidence(read.reading)) {
    consultant.onTurn?.(taskId, 'server_resolved');
  }
  return {
    outcome: `ok/consultant-task/${view.state}`,
    payload: wrapTask(id, consultantTaskFrom(taskId, parsed.sessionId, view, { contextId: read.reading.contextId, legacy, now }), legacy, false),
  };
}

export async function handleConsultantCancel({ id, taskId, legacy, now, consultant }) {
  const parsed = parseConsultantTaskId(taskId);
  const read = await readOrRefuse(id, taskId, parsed?.sessionId ?? null, consultant.engine);
  if (read.refusal) return read.refusal;
  const whole = consultantStateFor(read.reading);
  const blind = isUnreadable(read.reading);
  const view = blind ? null : consultantTurnFor(read.reading, parsed.turn);
  if (view === null && !blind) return { outcome: 'task-not-found/turn', payload: taskNotFound(id, taskId) };
  const { state } = view ?? whole;
  if (TERMINAL.has(state)) {
    return {
      outcome: `task-not-cancelable/${state}`,
      payload: errorResponse(
        id,
        ERROR_CODES.taskNotCancelable,
        `Task "${taskId}" has already finished (${STATES[state].current}), so it cannot be canceled.`,
        [errorInfo('TASK_NOT_CANCELABLE', { taskId, state: STATES[state].current })]
      ),
    };
  }
  try {
    await consultant.engine.cancel(parsed.sessionId);
  } catch (error) {
    return unavailable(id, error, taskId, 'consultant-unavailable/cancel');
  }
  if (view === null) {
    return unavailable(id, new Error(read.reading.queryError ?? 'the session could not be read'), taskId, 'consultant-cancel/unread', CANCEL_SENT_TEXT);
  }
  const after = { state: 'canceled', turn: view.turn, text: CANCELED_TEXT, closed: true };
  if (parsed.turn !== null && hasTurnEvidence(read.reading)) {
    consultant.onTurn?.(taskId, 'server_resolved');
  }
  return {
    outcome: 'ok/consultant-cancel',
    payload: wrapTask(id, consultantTaskFrom(taskId, parsed.sessionId, after, { contextId: read.reading.contextId, legacy, now }), legacy, false),
  };
}
