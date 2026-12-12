import { createHmac, randomBytes } from 'node:crypto';
import { A2A_METHODS_COUNTED } from './agent-hits.mjs';
import { ASK_SKILL_ID, CONSULTANT_SKILL_ID } from './a2a-audit-skill.mjs';
import { parseConsultantTaskId } from './consultant-task-id.mjs';
import { observeWithoutFailingResponse } from './observe-without-failing.mjs';

const STATES = new Set(['submitted', 'working', 'input_required', 'completed', 'failed', 'canceled']);
const MAX_PENDING = 32;

function endOutcome(status, outcome, info, protocolError) {
  if (info?.aborted) return 'aborted';
  if (info?.error || outcome?.includes('consultant-unavailable/start') || outcome?.includes('consultant-start/submitted')) return 'unknown';
  if (status >= 400) return 'http_error';
  return protocolError ? 'protocol_error' : 'ok';
}

/**
 * @param {{ key: Uint8Array, sink: (row: object) => unknown, controlled?: boolean, now?: () => Date, monotonic?: () => number }} options
 */
export function createA2aObserver({ key, sink, controlled = false, now = () => new Date(), monotonic = () => performance.now() }) {
  let pending = 0;
  const alias = (domain, value) => createHmac('sha256', key).update(domain).update(':').update(value).digest('hex').slice(0, 32);

  function submit(row) {
    if (pending >= MAX_PENDING) return;
    pending += 1;
    const release = () => { pending -= 1; };
    Promise.resolve().then(() => sink(row)).then(release, release);
  }

  return function begin() {
    let requestId;
    let started;
    observeWithoutFailingResponse(() => {
      started = monotonic();
      requestId = 'req-' + randomBytes(16).toString('hex');
    });
    if (!requestId) return undefined;

    let seq = 0;
    let method = 'unknown';
    let skill = 'unknown';
    let protocolError = false;
    let links = { linkEvidence: 'none' };
    let confirmed;

    function emit(transport, fields) {
      seq += 1;
      submit({
        v: 1,
        eventId: 'e-' + alias('event', requestId + '/' + seq),
        requestId,
        seq,
        observedAt: now().toISOString(),
        source: 'a2a',
        origin: controlled ? 'controlled' : 'unknown',
        method,
        skill,
        transport,
        ...links,
        ...fields,
      });
    }

    return {
      request(facts) {
        if (A2A_METHODS_COUNTED.includes(facts?.method)) method = facts.method;
        if ([ASK_SKILL_ID, CONSULTANT_SKILL_ID].includes(facts?.skill)) skill = facts.skill;
      },
      onTurn(taskId, evidence) {
        confirmed = { taskId, evidence };
      },
      onEvent(payload, transport = 'sse') {
        observeWithoutFailingResponse(() => {
          if (payload.error) protocolError = true;
          const result = payload.result;
          const task = result?.task ?? result?.statusUpdate ?? result;
          if (!task?.status || task.metadata?.skill !== CONSULTANT_SKILL_ID) return;
          skill = CONSULTANT_SKILL_ID;
          const taskId = task.taskId ?? task.id;
          const parsed = parseConsultantTaskId(taskId);
          if (parsed?.turn && parsed.sessionId === task.contextId && confirmed?.taskId === taskId) {
            links = {
              linkEvidence: confirmed.evidence,
              conversationRef: 'ctx-' + alias('conversation', parsed.sessionId),
              taskRef: 'task-' + alias('task', taskId),
            };
          }
          const state = String(task.status.state).replace(/^TASK_STATE_/, '').toLowerCase().replace('-', '_');
          emit(transport, { kind: 'task_state', state: STATES.has(state) ? state : 'unknown' });
        });
      },
      /** @param {{aborted: boolean, error?: unknown}} [info] */
      end(httpStatus, transport, outcome, info) {
        observeWithoutFailingResponse(() => {
          emit(transport, {
            kind: 'request_end',
            httpStatus,
            outcome: endOutcome(httpStatus, outcome, info, protocolError),
            durationMs: Math.min(86_400_000, Math.max(0, Math.round(monotonic() - started))),
          });
        });
      },
    };
  };
}
