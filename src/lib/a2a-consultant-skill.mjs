import {
  AGENT_CARD_URL,
  ERROR_CODES,
  badRequest,
  errorInfo,
  errorResponse,
} from './a2a-rpc.mjs';
import { ASK_SKILL_ID, AUDIT_SKILL_ID, CONSULTANT_SKILL_ID } from './a2a-audit-skill.mjs';
import {
  consultantTurnTaskId,
  isConsultantSessionId,
  isConsultantTaskId,
  parseConsultantTaskId,
} from './consultant-task-id.mjs';

export { CONSULTANT_SKILL_ID };

export const CANCEL_TASK_METHOD = 'CancelTask';
export const LEGACY_CANCEL_TASK_METHODS = Object.freeze(['tasks/cancel']);

export { isConsultantTaskId };

export const MAX_MESSAGE_CHARS = 4000;

export const WAIT_BUDGET_MS = 40_000;

export const WAIT_INTERVAL_MS = 750;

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
const CANCELED_TEXT = 'The session was canceled.';
const FAILED_TEXT = 'The session failed before this turn was answered.';
const UNANSWERED_TEXT = 'The session ended before this turn was answered.';
const NOT_KEPT_TEXT =
  'This turn was answered. Its text is not kept for this session; the latest answer is on the ' +
  "session's latest task.";

export function approvalFrom(params, text) {
  const metadata = { ...(params?.metadata ?? {}), ...(params?.message?.metadata ?? {}) };
  if (typeof metadata.approve === 'boolean') return metadata.approve;
  const word = String(text ?? '').trim().toLowerCase().replace(/[.!]+$/, '');
  if (APPROVE_WORDS.has(word)) return true;
  if (REFUSE_WORDS.has(word)) return false;
  return null;
}

export function wantsImmediateReturn(params) {
  const configuration = params?.configuration;
  if (!configuration || typeof configuration !== 'object') return false;
  return configuration.returnImmediately === true || configuration.blocking === false;
}

/**
 * @param {{ execution: string, status: object | null, session: object | null }} reading
 * @returns {{ state: keyof typeof STATES, text: string, awaiting?: string, ended?: string, toolId?: string, turn?: number }}
 */
export function consultantStateFor(reading) {
  const { execution, status, session } = reading;
  const last = session?.lastReply ?? null;
  const lastText = last?.text ?? '';
  const turn = last?.turn;

  if (execution === 'FAILED' || execution === 'TIMED_OUT' || execution === 'TERMINATED') {
    return { state: 'failed', text: lastText || `The session ended ${execution}.`, ended: execution.toLowerCase(), turn };
  }
  if (execution === 'CANCELED') return { state: 'canceled', text: lastText || 'The session was canceled.', turn };

  if (session?.ended?.reason === MODEL_UNAVAILABLE) {
    return { state: 'failed', text: lastText || FAILED_TEXT, ended: session.ended.reason, turn: session.ended.turn };
  }
  if (session?.ended) {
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

  if (!status) {
    return { state: 'submitted', text: "The session is started and durable, and waiting for Steward's worker." };
  }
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

function latestTurnOf(session) {
  return typeof session?.turns === 'number' ? session.turns : null;
}

function hasTurnEvidence(reading) {
  return Boolean(reading.status) && latestTurnOf(reading.session) !== null;
}

/**
 * @param {{ execution: string, status: object | null, session: object | null }} reading
 * @param {number | null} turn
 * @param {{ sent?: boolean }} [options]
 * @returns {{ state: keyof typeof STATES, turn: number | null, text: string, answer?: string, awaiting?: string, ended?: string, closed?: boolean, toolId?: string } | null}
 */
export function consultantTurnFor(reading, turn, { sent = false } = {}) {
  const whole = consultantStateFor(reading);
  const latest = latestTurnOf(reading.session);
  const replies = repliesOf(reading.session);
  const replyFor = (n) => replies.find((reply) => reply.turn === n) ?? null;
  const closed = TERMINAL.has(whole.state);
  const shared = { ...(whole.ended ? { ended: whole.ended } : {}), ...(closed ? { closed: true } : {}) };

  if (latest === null) {
    if (whole.state === 'input_required' && whole.awaiting === 'message') {
      return { state: 'completed', turn: turn ?? whole.turn ?? null, text: '', answer: whole.text, ...shared };
    }
    return { ...whole, turn: turn ?? whole.turn ?? null, ...shared };
  }

  const nextPending =
    !closed && RUNNING.has(whole.state) && latest >= 0 && (latest === 0 || replyFor(latest) !== null);
  const asked = turn ?? (nextPending ? latest + 1 : Math.max(latest, 1));

  if (asked > latest) {
    if (asked === latest + 1 && !closed && (nextPending || sent)) {
      return { state: whole.state === 'submitted' ? 'submitted' : 'working', turn: asked, text: whole.state === 'submitted' ? whole.text : WORKING_TEXT };
    }
    return null;
  }

  const reply = replyFor(asked);
  if (asked < latest) {
    return reply
      ? { state: 'completed', turn: asked, text: '', answer: reply.text, ...shared }
      : { state: 'completed', turn: asked, text: NOT_KEPT_TEXT, ...shared };
  }

  if (whole.ended === MODEL_UNAVAILABLE && asked === whole.turn) {
    return { state: 'failed', turn: asked, text: reply?.text ?? FAILED_TEXT, ...shared };
  }
  if (reply) return { state: 'completed', turn: asked, text: '', answer: reply.text, ...shared };
  if (whole.state === 'input_required' && whole.awaiting === 'message') {
    return { state: 'completed', turn: asked, text: NOT_KEPT_TEXT, ...shared };
  }
  if (whole.state === 'completed') return { state: 'completed', turn: asked, text: UNANSWERED_TEXT, ...shared };
  if (whole.state === 'canceled') return { state: 'canceled', turn: asked, text: CANCELED_TEXT, ...shared };
  if (whole.state === 'failed') return { state: 'failed', turn: asked, text: FAILED_TEXT, ...shared };
  return { ...whole, turn: asked, ...shared };
}

function textPart(text, legacy) {
  return legacy ? { kind: 'text', text } : { text, mediaType: 'text/markdown' };
}

/**
 * @param {string} taskId
 * @param {string} sessionId
 */
export function consultantTaskFrom(taskId, sessionId, view, { legacy, newId, now }) {
  const status = { state: STATES[view.state][legacy ? 'legacy' : 'current'], timestamp: now() };
  if (view.text) {
    status.message = {
      ...(legacy ? { kind: 'message', role: 'agent' } : { role: 'ROLE_AGENT' }),
      messageId: newId(),
      contextId: sessionId,
      taskId,
      parts: [textPart(view.text, legacy)],
    };
  }
  return {
    ...(legacy ? { kind: 'task' } : {}),
    id: taskId,
    contextId: sessionId,
    status,
    ...(view.answer === undefined
      ? {}
      : {
          artifacts: [
            {
              artifactId: `${taskId}-answer`,
              name: 'answer',
              description: "Steward's answer to this turn, as markdown.",
              parts: [textPart(view.answer, legacy)],
            },
          ],
        }),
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

function unavailable(id, error, taskId, outcome) {
  const detail = (error instanceof Error ? `${error.name}: ${error.message}` : String(error))
    .replace(/\s+/g, ' ')
    .slice(0, 300);
  return {
    outcome,
    detail,
    payload: errorResponse(id, ERROR_CODES.internal, taskId ? UNAVAILABLE_TASK_TEXT : UNAVAILABLE_TEXT, [
      errorInfo('CONSULTANT_UNAVAILABLE', taskId ? { taskId } : undefined),
    ]),
  };
}

function wrapTask(id, task, legacy, inSendMessage) {
  return { jsonrpc: '2.0', id, result: inSendMessage && !legacy ? { task } : task };
}

async function readOrRefuse(id, named, sessionId, engine) {
  if (sessionId === null) return { refusal: { outcome: 'task-not-found/malformed', payload: taskNotFound(id, named) } };
  try {
    return { reading: await engine.read(sessionId) };
  } catch (error) {
    if (error?.name === 'ConsultantNotFound') {
      return { refusal: { outcome: 'task-not-found/unknown', payload: taskNotFound(id, named) } };
    }
    return { refusal: unavailable(id, error, named, 'consultant-unavailable/read') };
  }
}

function tooLong(id) {
  return {
    outcome: 'invalid-params/consultant-too-long',
    payload: errorResponse(
      id,
      ERROR_CODES.invalidParams,
      `Invalid parameters. A message to Steward is ${MAX_MESSAGE_CHARS} characters at most.`,
      [badRequest([{ field: 'message.parts', description: `At most ${MAX_MESSAGE_CHARS} characters of text.` }])]
    ),
  };
}

async function waitForTurn(engine, sessionId, turn, { deadline, clock }) {
  let view = { state: 'working', turn, text: WORKING_TEXT };
  for (;;) {
    const left = deadline - clock.now();
    if (left <= 0) return view;
    try {
      view = consultantTurnFor(await engine.read(sessionId, { within: left }), turn, { sent: true }) ?? view;
    } catch {
      return view;
    }
    if (!RUNNING.has(view.state)) return view;
    if (deadline - clock.now() <= WAIT_INTERVAL_MS) return view;
    await clock.sleep(WAIT_INTERVAL_MS);
  }
}

const REAL_CLOCK = Object.freeze({
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
});

/**
 * @returns {Promise<{ refusal: { outcome: string, payload: object, detail?: string } } | { sessionId: string, turn: number, turnTask: string, accepted: boolean, outcome: string }>}
 */
async function deliverMessage({ id, params, text, taskId, contextId, consultant }) {
  if (text.length > MAX_MESSAGE_CHARS) return { refusal: tooLong(id) };
  const engine = consultant.engine;

  const namedTask = taskId === null ? null : parseConsultantTaskId(taskId);
  if (taskId !== null && namedTask === null) {
    return { refusal: { outcome: 'task-not-found/malformed', payload: taskNotFound(id, taskId) } };
  }
  const sessionId = namedTask?.sessionId ?? (isConsultantSessionId(contextId) ? contextId : null);

  if (sessionId === null) {
    const verdict = await consultant.checkLimit();
    if (!verdict.allowed) {
      return {
        refusal: {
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
        },
      };
    }
    let started;
    try {
      started = await engine.start(text);
    } catch (error) {
      return { refusal: unavailable(id, error, undefined, 'consultant-unavailable/start') };
    }
    consultant.onTurn?.(consultantTurnTaskId(started.workflowId, 1), 'server_issued');
    return {
      sessionId: started.workflowId,
      turn: 1,
      turnTask: consultantTurnTaskId(started.workflowId, 1),
      accepted: started.accepted,
      outcome: 'ok/consultant-start',
    };
  }

  const named = taskId ?? sessionId;
  const read = await readOrRefuse(id, named, sessionId, engine);
  if (read.refusal) return { refusal: read.refusal };
  const whole = consultantStateFor(read.reading);

  if (TERMINAL.has(whole.state)) {
    return {
      refusal: {
        outcome: `task-terminal/${whole.state}`,
        payload: errorResponse(
          id,
          ERROR_CODES.unsupportedOperation,
          `The session "${sessionId}" has ended (${STATES[whole.state].current}) and takes no more ` +
            'messages. Send the message again with no context id and no task id to start a new session.',
          [errorInfo('UNSUPPORTED_OPERATION', { taskId: named, state: STATES[whole.state].current })]
        ),
      },
    };
  }
  if (RUNNING.has(whole.state)) {
    return {
      refusal: {
        outcome: 'task-busy',
        payload: errorResponse(
          id,
          ERROR_CODES.unsupportedOperation,
          `The session "${sessionId}" is still working on the last message. Poll GetTask on that ` +
            "turn's task until it leaves TASK_STATE_WORKING, then send again.",
          [errorInfo('UNSUPPORTED_OPERATION', { taskId: named, state: STATES[whole.state].current })]
        ),
      },
    };
  }

  const latest = latestTurnOf(read.reading.session) ?? whole.turn ?? 0;
  const turn = whole.awaiting === 'message' ? latest + 1 : Math.max(latest, 1);

  try {
    if (whole.awaiting === 'answer') {
      await engine.answer(sessionId, whole.toolId, text);
    } else if (whole.awaiting === 'approval') {
      const approved = approvalFrom(params, text);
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
      await engine.decide(sessionId, whole.toolId, approved);
    } else {
      await engine.send(sessionId, text);
    }
  } catch (error) {
    if (error?.name === 'ConsultantNotFound') {
      return { refusal: { outcome: 'task-not-found/unknown', payload: taskNotFound(id, named) } };
    }
    return { refusal: unavailable(id, error, named, 'consultant-unavailable/send') };
  }

  if (hasTurnEvidence(read.reading)) {
    consultant.onTurn?.(consultantTurnTaskId(sessionId, turn), whole.awaiting === 'message' ? 'server_issued' : 'server_resolved');
  }
  return {
    sessionId,
    turn,
    turnTask: consultantTurnTaskId(sessionId, turn),
    accepted: true,
    outcome: `ok/consultant-reply/${whole.awaiting}`,
  };
}

function deliveredView(delivered, { poll }) {
  const hint = poll ? ` Poll GetTask with id "${delivered.turnTask}".` : '';
  return delivered.accepted
    ? { state: 'working', turn: delivered.turn, text: `${WORKING_TEXT}${hint}` }
    : {
        state: 'submitted',
        turn: delivered.turn,
        text: `The session is started and durable, and waiting for Steward's worker.${hint}`,
      };
}

/**
 * @param {{ id: any, params: object, text: string, taskId: string | null, contextId: string | null, legacy: boolean, newId: () => string, now: () => string, consultant: { checkLimit: () => Promise<object>, engine: object, startedAt?: number, clock?: { now: () => number, sleep: (ms: number) => Promise<void> } } }} input
 */
export async function handleConsultantMessage({ id, params, text, taskId, contextId, legacy, newId, now, consultant }) {
  const clock = consultant.clock ?? REAL_CLOCK;
  const deadline = (consultant.startedAt ?? clock.now()) + WAIT_BUDGET_MS;

  const delivered = await deliverMessage({ id, params, text, taskId, contextId, consultant });
  if (delivered.refusal) return delivered.refusal;

  let view = deliveredView(delivered, { poll: true });
  if (delivered.accepted && !wantsImmediateReturn(params)) {
    const waited = await waitForTurn(consultant.engine, delivered.sessionId, delivered.turn, { deadline, clock });
    view = RUNNING.has(waited.state) ? view : waited;
  }
  return {
    outcome: delivered.outcome === 'ok/consultant-start' ? `${delivered.outcome}/${view.state}` : delivered.outcome,
    payload: wrapTask(
      id,
      consultantTaskFrom(delivered.turnTask, delivered.sessionId, view, { legacy, newId, now }),
      legacy,
      true
    ),
  };
}

export async function* streamConsultantMessage({ id, params, text, taskId, contextId, newId, now, consultant }) {
  const clock = consultant.clock ?? REAL_CLOCK;
  const signal = consultant.signal ?? { aborted: false };
  const deadline = (consultant.startedAt ?? clock.now()) + WAIT_BUDGET_MS;
  const shape = { legacy: false, newId, now };
  const event = (result) => ({ jsonrpc: '2.0', id, result });

  const delivered = await deliverMessage({ id, params, text, taskId, contextId, consultant });
  if (delivered.refusal) {
    yield delivered.refusal.payload;
    return { outcome: delivered.refusal.outcome, ...(delivered.refusal.detail ? { detail: delivered.refusal.detail } : {}) };
  }
  const { sessionId, turn, turnTask } = delivered;
  const taskFor = (view) => consultantTaskFrom(turnTask, sessionId, view, shape);
  const statusUpdate = (view) => {
    const task = taskFor(view);
    return event({ statusUpdate: { taskId: turnTask, contextId: sessionId, status: task.status, metadata: task.metadata } });
  };

  const first = deliveredView(delivered, { poll: false });
  yield event({ task: taskFor(first) });
  if (!delivered.accepted || wantsImmediateReturn(params)) {
    return { outcome: `${delivered.outcome}/${first.state}/immediate` };
  }

  for (;;) {
    if (signal.aborted) return { outcome: `${delivered.outcome}/client-gone` };
    const left = deadline - clock.now();
    if (left <= 0) break;
    let view;
    try {
      view = consultantTurnFor(await consultant.engine.read(sessionId, { within: left }), turn, { sent: true });
    } catch {
      break;
    }
    if (view && !RUNNING.has(view.state)) {
      const task = taskFor(view);
      for (const artifact of task.artifacts ?? []) {
        yield event({ artifactUpdate: { taskId: turnTask, contextId: sessionId, artifact, lastChunk: true } });
      }
      yield statusUpdate(view);
      return { outcome: `${delivered.outcome}/${view.state}` };
    }
    if (deadline - clock.now() <= WAIT_INTERVAL_MS) break;
    await clock.sleep(WAIT_INTERVAL_MS);
  }

  yield statusUpdate({ state: 'working', turn, text: `${WORKING_TEXT} Poll GetTask with id "${turnTask}".` });
  return { outcome: `${delivered.outcome}/working/budget` };
}

export async function handleConsultantGetTask({ id, taskId, legacy, newId, now, consultant }) {
  const parsed = parseConsultantTaskId(taskId);
  const read = await readOrRefuse(id, taskId, parsed?.sessionId ?? null, consultant.engine);
  if (read.refusal) return read.refusal;
  const view = consultantTurnFor(read.reading, parsed.turn);
  if (view === null) return { outcome: 'task-not-found/turn', payload: taskNotFound(id, taskId) };
  if (parsed.turn !== null && hasTurnEvidence(read.reading)) {
    consultant.onTurn?.(taskId, 'server_resolved');
  }
  return {
    outcome: `ok/consultant-task/${view.state}`,
    payload: wrapTask(id, consultantTaskFrom(taskId, parsed.sessionId, view, { legacy, newId, now }), legacy, false),
  };
}

export async function handleConsultantCancel({ id, taskId, legacy, newId, now, consultant }) {
  const parsed = parseConsultantTaskId(taskId);
  const read = await readOrRefuse(id, taskId, parsed?.sessionId ?? null, consultant.engine);
  if (read.refusal) return read.refusal;
  const whole = consultantStateFor(read.reading);
  const view = consultantTurnFor(read.reading, parsed.turn);
  if (view === null) return { outcome: 'task-not-found/turn', payload: taskNotFound(id, taskId) };
  if (TERMINAL.has(whole.state)) {
    return {
      outcome: `task-not-cancelable/${whole.state}`,
      payload: errorResponse(
        id,
        ERROR_CODES.taskNotCancelable,
        `The session of task "${taskId}" has already ended (${STATES[whole.state].current}), so it cannot be canceled.`,
        [errorInfo('TASK_NOT_CANCELABLE', { taskId, state: STATES[whole.state].current })]
      ),
    };
  }
  try {
    await consultant.engine.close(parsed.sessionId);
  } catch (error) {
    return unavailable(id, error, taskId, 'consultant-unavailable/cancel');
  }
  const after =
    view.state === 'completed'
      ? { ...view, closed: true }
      : { state: 'canceled', turn: view.turn, text: CANCELED_TEXT, closed: true };
  if (parsed.turn !== null && hasTurnEvidence(read.reading)) {
    consultant.onTurn?.(taskId, 'server_resolved');
  }
  return {
    outcome: 'ok/consultant-cancel',
    payload: wrapTask(id, consultantTaskFrom(taskId, parsed.sessionId, after, { legacy, newId, now }), legacy, false),
  };
}
