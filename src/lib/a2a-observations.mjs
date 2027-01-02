import { createHmac, randomBytes } from 'node:crypto';
import { A2A_METHODS_COUNTED } from './agent-hits.mjs';
import { ASK_SKILL_ID, CONSULTANT_SKILL_ID } from './a2a-audit-skill.mjs';
import { parseConsultantTaskId } from './consultant-task-id.mjs';
import { observeWithoutFailingResponse } from './observe-without-failing.mjs';

const STATES = new Set(['submitted', 'working', 'input_required', 'completed', 'failed', 'canceled']);
const MAX_PENDING = 32;

function endOutcome(status, outcome, info, protocolError) {
  if (info?.aborted) return 'aborted';
  if (info?.error || outcome?.includes('consultant-unavailable/start')) return 'unknown';
  if (status >= 400) return 'http_error';
  return protocolError ? 'protocol_error' : 'ok';
}

function boundedSink() {
  let pending = 0;
  let dropped = 0;
  function submit(write, afterWrite = undefined) {
    if (pending >= MAX_PENDING) {
      dropped += 1;
      return false;
    }
    pending += 1;
    const release = () => { pending -= 1; };
    Promise.resolve().then(write).then(() => {
      release();
      afterWrite?.();
    }, release);
    return true;
  }
  return { submit, drops: () => dropped };
}

/**
 * @param {{ key: Uint8Array, sink: (row: object, censusHour?: string, report?: (result: string) => void) => unknown, coverage?: (signed: Promise<boolean>, category: string, row: object) => ((result: string) => void) | undefined, waitSink?: (wait: object) => unknown, controlled?: boolean, now?: () => Date, monotonic?: () => number }} options
 */
export function createA2aObserver({ key, sink, coverage, waitSink, controlled = false, now = () => new Date(), monotonic = () => performance.now() }) {
  const observations = boundedSink();
  const waits = boundedSink();
  const alias = (domain, value) => createHmac('sha256', key).update(domain).update(':').update(value).digest('hex').slice(0, 32);

  function begin(signed = Promise.resolve(false)) {
    let requestId;
    let started;
    observeWithoutFailingResponse(() => {
      started = monotonic();
      requestId = 'req-' + randomBytes(16).toString('hex');
    });
    if (!requestId) return undefined;

    let censusHour;
    let seq = 0;
    let method = 'unknown';
    let skill = 'unknown';
    let protocolError = false;
    let links = { linkEvidence: 'none' };
    let confirmed;

    function emit(transport, fields, awaiting = undefined) {
      seq += 1;
      const eventId = 'e-' + alias('event', requestId + '/' + seq);
      const row = {
        v: 1,
        eventId,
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
      };
      const terminal = row.kind === 'task_state' && ['completed', 'failed', 'canceled'].includes(row.state);
      const category = terminal ? 'terminal' : method === 'GetTask' ? 'poll' : row.kind === 'request_end' ? 'end' : 'state';
      const report = coverage?.(signed, category, row);
      report?.('eligible');
      const afterWrite = waitSink && (awaiting === 'answer' || awaiting === 'approval')
        ? () => waits.submit(() => waitSink({ v: 1, eventId, reason: awaiting }))
        : undefined;
      if (!observations.submit(() => sink(row, censusHour, report), afterWrite)) report?.('queuedrop');
    }

    return {
      /** @param {Date} [censusAt] */
      request(facts, censusAt) {
        censusHour = censusAt?.toISOString().slice(0, 13);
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
          if (parsed?.turn && parsed.sessionId === task.metadata.workflowId && confirmed?.taskId === taskId) {
            links = {
              linkEvidence: confirmed.evidence,
              conversationRef: 'ctx-' + alias('conversation', parsed.sessionId),
              taskRef: 'task-' + alias('task', taskId),
            };
          }
          const state = String(task.status.state).replace(/^TASK_STATE_/, '').toLowerCase().replace('-', '_');
          const awaiting = state === 'input_required' ? task.metadata.awaiting : undefined;
          emit(transport, { kind: 'task_state', state: STATES.has(state) ? state : 'unknown' }, awaiting);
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
  }

  begin.drops = () => ({ observations: observations.drops(), waits: waits.drops() });
  return begin;
}
