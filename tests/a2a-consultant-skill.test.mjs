import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { flaggedImportsReachedFrom, modulesReachedFrom } from './helpers/import-graph.mjs';
import {
  CONSULTANT_SKILL_ID,
  approvalFrom,
  consultantStateFor,
  consultantTurnFor,
  isConsultantTaskId,
  CANCEL_SENT_TEXT,
  CLOSED_UNREADABLE_TEXT,
  UNAVAILABLE_TASK_TEXT,
  UNAVAILABLE_TEXT,
  WAIT_BUDGET_MS,
  WAIT_INTERVAL_MS,
  WORKER_BUDGET_MS,
  wantsImmediateReturn,
} from '../src/lib/a2a-consultant-skill.mjs';
import { ASK_SKILL_ID, AUDIT_SKILL_ID, routeMessage } from '../src/lib/a2a-audit-skill.mjs';
import { A2A_METHOD, STREAM_METHOD, respond, respondOrStream } from '../src/lib/a2a-responder.mjs';
import { sessionIdForContext } from '../src/lib/a2a-retry.mjs';
import {
  CONSULTANT_SESSION_QUERY,
  CONSULTANT_TASK_QUEUE,
  CONSULTANT_WORKFLOW_TYPE,
  consultantTaskIdFor,
  consultantTurnTaskId,
  isConsultantSessionId,
  parseConsultantTaskId,
} from '../src/lib/consultant-task-id.mjs';
import { createConsultantEngine } from '../src/lib/a2a-consultant-temporal.mjs';

const read = (path) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8');

const ID = consultantTaskIdFor('0f8fad5b-d9cb-469f-a165-70867728950e');
const T1 = consultantTurnTaskId(ID, 1);
const T2 = consultantTurnTaskId(ID, 2);

test('the names the site calls the consultant by match the package', () => {
  const names = read('agents/consultant/src/names.ts');
  const config = read('agents/consultant/src/config.ts');
  assert.match(names, new RegExp(`AGENT_NAME = '${CONSULTANT_WORKFLOW_TYPE}'`));
  assert.match(names, new RegExp(`SESSION_QUERY = '${CONSULTANT_SESSION_QUERY}'`));
  assert.match(config, new RegExp(`DEFAULT_TASK_QUEUE = '${CONSULTANT_TASK_QUEUE}'`));
});

const CONSULTANT_PACKAGE = /agent-harness|agent-kit|agents\/consultant|@mattpyle\/consultant|strands/;

test('the adapter imports nothing from the consultant package or Agent Kit', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const modules = modulesReachedFrom(join(root, 'src/pages/a2a.ts'), root);
  assert.ok(modules.has('src/lib/a2a-consultant-temporal.mjs'));
  assert.deepEqual(flaggedImportsReachedFrom(join(root, 'src/pages/a2a.ts'), root, { flagged: (target) => CONSULTANT_PACKAGE.test(target) }), []);
});

test('the consultant import check finds a package, a path and a dynamic import, direct or through a helper', () => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-consultant-imports-'));
  const write = (name, text) => {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  };
  write('entry.mjs', "import './lib/helper.mjs';\nconst later = await import('@mattpyle/consultant');\n");
  write('lib/helper.mjs', "import { run } from '../agents/consultant/src/run.mjs';\n");
  write('agents/consultant/src/run.mjs', 'export const run = 1;\n');
  assert.deepEqual(
    flaggedImportsReachedFrom(join(dir, 'entry.mjs'), dir, { flagged: (target) => CONSULTANT_PACKAGE.test(target) }),
    ['entry.mjs -> @mattpyle/consultant', 'entry.mjs -> lib/helper.mjs -> agents/consultant/src/run.mjs'],
  );
});

test('a session id is the prefix and a whole UUID; a task id adds the turn; nothing else passes', () => {
  assert.ok(isConsultantTaskId(ID));
  assert.ok(isConsultantSessionId(ID));
  assert.deepEqual(parseConsultantTaskId(ID), { sessionId: ID, turn: null });
  assert.equal(T2, `${ID}-t2`);
  assert.ok(isConsultantTaskId(T2));
  assert.equal(isConsultantSessionId(T2), false, 'a turn id is not a context id');
  assert.deepEqual(parseConsultantTaskId(T2), { sessionId: ID, turn: 2 });
  for (const id of ['a2a-consultant-', 'a2a-consultant-x', `${ID}x`, `${ID}/`, `${ID}-t0`, `${ID}-t`, `${ID}-t1x`, `${ID}-2`, 'steward-audit-example.com-deep-1a2b3c4d', 42, null]) {
    assert.equal(isConsultantTaskId(id), false, String(id));
    assert.equal(parseConsultantTaskId(id), null, String(id));
  }
});

const PLAIN = ['Can you check my site?', 'What is this site about?', 'audit example.com', 'Run a deep audit of example.com'];

test('with a model, a message that names no skill goes to the model, whatever its wording', () => {
  for (const text of PLAIN) {
    assert.deepEqual(routeMessage({}, text, { model: true }), { skill: CONSULTANT_SKILL_ID, explicit: false }, text);
  }
});

test('with a model, a named audit or ask skill is still answered by that skill', () => {
  const audit = routeMessage({ message: { metadata: { skill: AUDIT_SKILL_ID } } }, 'audit example.com', { model: true });
  assert.equal(audit.skill, AUDIT_SKILL_ID);
  assert.equal(audit.tier, 'fast');
  assert.equal(audit.target, 'example.com');
  assert.equal(routeMessage({ metadata: { skill: ASK_SKILL_ID } }, 'audit example.com', { model: true }).skill, ASK_SKILL_ID);
});

test('without a model, a message that names no skill is sorted by wording, as before', () => {
  for (const options of [undefined, {}, { model: false }]) {
    for (const text of ['Can you check my site?', 'What is this site about?', 'consult on example.com']) {
      assert.equal(routeMessage({}, text, options).skill, ASK_SKILL_ID, text);
    }
    assert.equal(routeMessage({}, 'audit example.com', options).skill, AUDIT_SKILL_ID);
    assert.equal(routeMessage({}, 'Run a deep audit of example.com', options).tier, 'deep');
  }
});

test('a name or a task id reaches the model with or without one configured', () => {
  for (const options of [{ model: false }, { model: true }]) {
    assert.equal(routeMessage({ message: { metadata: { skill: CONSULTANT_SKILL_ID } } }, 'hi', options).skill, CONSULTANT_SKILL_ID);
    assert.equal(routeMessage({ metadata: { skill: CONSULTANT_SKILL_ID } }, 'audit example.com', options).skill, CONSULTANT_SKILL_ID);
    assert.equal(routeMessage({ message: { taskId: ID } }, 'example.com', options).skill, CONSULTANT_SKILL_ID);
    assert.equal(routeMessage({ message: { taskId: T2 } }, 'example.com', options).skill, CONSULTANT_SKILL_ID);
  }
});

test('an approval is a whole yes or no, or metadata.approve', () => {
  for (const yes of ['yes', 'Yes.', 'approve', ' OK ']) assert.equal(approvalFrom({}, yes), true, yes);
  for (const no of ['no', 'No!', 'decline', 'refuse']) assert.equal(approvalFrom({}, no), false, no);
  for (const unclear of ['yes, but audit example.org', 'maybe', 'sure thing']) assert.equal(approvalFrom({}, unclear), null, unclear);
  assert.equal(approvalFrom({ message: { metadata: { approve: false } } }, 'yes'), false);
});

const status = (over = {}) => ({
  current_turn: 1,
  turn_active: false,
  pending_turns: [],
  pending_callbacks: [],
  pending_approvals: [],
  close_reason: null,
  ...over,
});
const session = (over = {}) => ({
  turns: 1,
  ended: null,
  lastReply: { turn: 1, text: 'The answer.' },
  replies: [{ turn: 1, text: 'The answer.' }],
  ...over,
});
const twoTurns = (over = {}) =>
  session({
    turns: 2,
    lastReply: { turn: 2, text: 'Second answer.' },
    replies: [{ turn: 1, text: 'The answer.' }, { turn: 2, text: 'Second answer.' }],
    ...over,
  });
const open = (over = {}) => ({ execution: 'RUNNING', status: status(), session: session(), ...over });
const NEVER_TAKEN = { execution: 'RUNNING', status: null, session: null, neverTaken: true };
const UNSTARTED = { turns: 0, ended: null, lastReply: null, replies: [] };
const LIFETIME = { reason: 'cap:lifetime', turn: 2 };
const CANNOT = "Steward can't answer right now. Please try again later.";
const unavailableSession = () =>
  session({
    turns: 3,
    lastReply: { turn: 3, text: CANNOT },
    replies: [{ turn: 1, text: 'The answer.' }, { turn: 2, text: 'Second answer.' }, { turn: 3, text: CANNOT }],
    ended: { reason: 'model:unavailable', turn: 3 },
  });

test('the state mapping, row by row', () => {
  const cases = [
    [{ execution: 'RUNNING', status: status({ turn_active: true }), session: session({ lastReply: null }) }, 'working'],
    [{ execution: 'RUNNING', status: status({ pending_turns: [{}] }), session: session() }, 'working'],
    [{ execution: 'RUNNING', status: status(), session: session({ lastReply: null }) }, 'working'],
    [{ execution: 'RUNNING', status: null, session: null, neverTaken: true }, 'submitted'],
    [{ execution: 'RUNNING', status: status(), session: session(), cancelRequested: true }, 'canceled'],
    [{ execution: 'CANCELLED', status: status({ pending_callbacks: [{ tool_id: 't1', tool_input: { question: 'Which?' } }] }), session: session() }, 'canceled'],
    [{ execution: 'RUNNING', status: status({ turn_active: true, pending_callbacks: [{ tool_id: 't1', tool_input: { question: 'Which site?' } }] }), session: session() }, 'input_required', 'answer', 'Which site?'],
    [{ execution: 'RUNNING', status: status({ turn_active: true, pending_approvals: [{ tool_id: 't2', tool_input: { url: 'example.com' } }] }), session: session() }, 'input_required', 'approval'],
    [{ execution: 'RUNNING', status: status(), session: session() }, 'input_required', 'message', 'The answer.'],
    [{ execution: 'RUNNING', status: status(), session: session({ ended: { reason: 'cap:turns', turn: 1 } }) }, 'completed', undefined, 'The answer.', 'cap:turns'],
    [{ execution: 'COMPLETED', status: status({ close_reason: 'requested' }), session: session({ ended: { reason: 'cap:tokens', turn: 1 } }) }, 'completed', undefined, 'The answer.', 'cap:tokens'],
    [{ execution: 'COMPLETED', status: status({ close_reason: 'idle_timeout_expired' }), session: session() }, 'completed', undefined, 'The answer.', 'idle'],
    [open({ session: unavailableSession() }), 'failed', undefined, CANNOT, 'model:unavailable'],
    [{ execution: 'COMPLETED', status: status({ close_reason: 'requested' }), session: unavailableSession() }, 'failed', undefined, CANNOT, 'model:unavailable'],
    [{ execution: 'COMPLETED', status: status({ close_reason: 'requested' }), session: session() }, 'canceled', undefined, 'The answer.'],
    [{ execution: 'RUNNING', status: status({ close_reason: 'requested' }), session: session() }, 'canceled'],
    [{ execution: 'TIMED_OUT', status: null, session: null }, 'failed', undefined, undefined, 'timed_out'],
    [{ execution: 'TERMINATED', status: null, session: null }, 'failed'],
    [{ execution: 'FAILED', status: null, session: session() }, 'failed', undefined, 'The answer.'],
  ];
  for (const [reading, state, awaiting, text, ended] of cases) {
    const view = consultantStateFor(reading);
    const label = JSON.stringify(reading);
    assert.equal(view.state, state, label);
    assert.equal(view.awaiting, awaiting, label);
    if (text !== undefined) assert.equal(view.text, text, label);
    if (ended !== undefined) assert.equal(view.ended, ended, label);
  }
});

function fakeEngine(reading) {
  const calls = [];
  return {
    calls,
    engine: {
      start: async (text) => (calls.push(['start', text]), { workflowId: ID }),
      read: async (sessionId, options) => {
        calls.push(['read', sessionId, ...(options?.within === undefined ? [] : [options.within])]);
        if (sessionId !== ID) throw Object.assign(new Error('missing'), { name: 'ConsultantNotFound' });
        return typeof reading === 'function' ? reading(calls) : reading;
      },
      sentBefore: async () => assert.fail('a short message id names no earlier send'),
      answer: async (...args) => void calls.push(['answer', ...args.slice(0, -1)]),
      decide: async (...args) => void calls.push(['decide', ...args.slice(0, -1)]),
      send: async (...args) => void calls.push(['send', ...args.slice(0, -1)]),
      cancel: async (...args) => void calls.push(['cancel', ...args]),
    },
  };
}

function fakeClock() {
  let t = 1_000_000;
  const sleeps = [];
  return { sleeps, clock: { now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; } }, advance: (ms) => { t += ms; } };
}

let n = 0;
async function rpc(method, params, consultant) {
  return respond(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), {
    digest: {},
    newId: () => `id-${++n}`,
    now: () => '2026-11-13T00:00:00.000Z',
    consultant,
  });
}
const message = (text, extra = {}) => ({ message: { role: 'ROLE_USER', messageId: 'm', parts: [{ text }], ...extra } });
const allow = async () => ({ allowed: true });
const answerOf = (task) => task.artifacts?.[0]?.parts?.[0]?.text;

test('each turn is its own task: earlier turns stay completed, the latest follows the session', () => {
  const asking = status({ turn_active: true, pending_callbacks: [{ tool_id: 't1', tool_input: { question: 'Which site?' } }] });
  const cases = [
    [open(), 1, 'completed', 'The answer.'],
    [open(), null, 'completed', 'The answer.'],
    [open({ session: twoTurns() }), 1, 'completed', 'The answer.'],
    [open({ session: twoTurns() }), 2, 'completed', 'Second answer.'],
    [open({ session: twoTurns() }), null, 'completed', 'Second answer.'],
    [open({ session: twoTurns() }), 3, null],
    [open({ status: status({ turn_active: true }), session: session({ turns: 2 }) }), 1, 'completed', 'The answer.'],
    [open({ status: status({ turn_active: true }), session: session({ turns: 2 }) }), 2, 'working'],
    [open({ status: status({ turn_active: true }), session: session({ turns: 2 }) }), null, 'working'],
    [open({ status: asking, session: session({ turns: 2 }) }), 2, 'input_required', undefined, { awaiting: 'answer', text: 'Which site?' }],
    [open({ status: asking, session: session({ turns: 2 }) }), 1, 'completed', 'The answer.'],
    [open({ status: status({ pending_turns: [{}] }) }), 2, 'working'],
    [open({ status: status({ pending_turns: [{}] }) }), 1, 'completed', 'The answer.'],
    [open({ status: status({ pending_turns: [{}] }) }), null, 'working'],
    [open({ status: status({ pending_turns: [{}] }), session: session({ turns: 0, lastReply: null, replies: [] }) }), 1, 'working'],
    [NEVER_TAKEN, 1, 'submitted'],
    [NEVER_TAKEN, null, 'submitted'],
    [NEVER_TAKEN, 2, null],
    [{ ...NEVER_TAKEN, cancelRequested: true }, 1, 'canceled', undefined, { closed: true }],
    [{ ...NEVER_TAKEN, execution: 'TIMED_OUT' }, 1, 'failed', undefined, { closed: true }],
    [{ execution: 'CANCELLED', status: status(), session: UNSTARTED }, 1, 'canceled', undefined, { closed: true }],
    [{ execution: 'CANCELLED', status: status(), session: twoTurns() }, 1, 'completed', 'The answer.'],
    [{ execution: 'CANCELLED', status: status({ pending_turns: [{}] }), session: session() }, 2, 'canceled'],
    [{ execution: 'CANCELLED', status: status(), session: session() }, 2, null],
    [open({ status: status({ turn_active: true }), session: session({ turns: 2, ended: LIFETIME }) }), 2, 'working'],
    [open({ status: asking, session: session({ turns: 2, ended: LIFETIME }) }), 2, 'input_required', undefined, { awaiting: 'answer' }],
    [open({ status: status({ turn_active: true, close_reason: 'requested' }), session: session({ turns: 2, ended: LIFETIME }) }), 2, 'failed', undefined, { ended: 'cap:lifetime', text: 'The session ended before this turn was answered.' }],
    [open({ session: session({ ended: { reason: 'cap:turns', turn: 1 } }) }), 1, 'completed', 'The answer.', { ended: 'cap:turns', closed: true }],
    [{ execution: 'COMPLETED', status: status({ close_reason: 'idle_timeout_expired' }), session: twoTurns() }, 1, 'completed', 'The answer.', { ended: 'idle', closed: true }],
    [{ execution: 'COMPLETED', status: status({ close_reason: 'requested' }), session: twoTurns() }, 2, 'completed', 'Second answer.', { closed: true }],
    [{ execution: 'COMPLETED', status: status({ close_reason: 'requested' }), session: session({ turns: 2 }) }, 2, 'canceled', undefined, { closed: true, text: 'The session was canceled.' }],
    [{ execution: 'COMPLETED', status: status({ close_reason: 'requested' }), session: session({ turns: 2 }) }, 1, 'completed', 'The answer.', { closed: true }],
    [{ execution: 'FAILED', status: null, session: session({ turns: 2 }) }, 2, 'failed', undefined, { closed: true, text: 'The session failed before this turn was answered.' }],
    [{ execution: 'COMPLETED', status: status({ close_reason: 'idle_timeout_expired' }), session: session({ turns: 2 }) }, 2, 'failed', undefined, { closed: true, text: 'The session ended before this turn was answered.' }],
    [{ execution: 'FAILED', status: null, session: session({ turns: 2 }) }, 1, 'completed', 'The answer.'],
    [{ execution: 'TIMED_OUT', status: null, session: null }, 1, 'failed'],
    [open({ session: unavailableSession() }), 3, 'failed', undefined, { text: CANNOT, ended: 'model:unavailable', closed: true }],
    [open({ session: unavailableSession() }), null, 'failed', undefined, { text: CANNOT }],
    [open({ session: unavailableSession() }), 2, 'completed', 'Second answer.'],
    [{ execution: 'COMPLETED', status: status({ close_reason: 'requested' }), session: unavailableSession() }, 1, 'completed', 'The answer.'],
  ];
  for (const [reading, turn, state, answer, extra] of cases) {
    const view = consultantTurnFor(reading, turn);
    const label = `${JSON.stringify(reading)} turn ${turn}`;
    if (state === null) {
      assert.equal(view, null, label);
      continue;
    }
    assert.equal(view.state, state, label);
    assert.equal(view.answer, answer, label);
    for (const [key, value] of Object.entries(extra ?? {})) assert.equal(view[key], value, `${label} ${key}`);
  }
});

test('a session read from a worker older than replies: the latest turn answers, an earlier one says its text is not kept', () => {
  const old = { turns: 2, ended: null, lastReply: { turn: 2, text: 'Second answer.' } };
  const latest = consultantTurnFor(open({ session: old }), 2);
  assert.equal(latest.state, 'completed');
  assert.equal(latest.answer, 'Second answer.');
  const earlier = consultantTurnFor(open({ session: old }), 1);
  assert.equal(earlier.state, 'completed');
  assert.equal(earlier.answer, undefined, 'no artifact is invented');
  assert.match(earlier.text, /not kept/);
  assert.equal(consultantTurnFor(open({ session: old }), null).answer, 'Second answer.');
});

test('a new session is charged before it starts, and a refusal starts nothing and names the other doors', async () => {
  const fake = fakeEngine(open());
  let charged = 0;
  const refused = await rpc(A2A_METHOD, message('hi'), {
    checkLimit: async () => (charged++, { allowed: false, scope: 'global', reason: 'this endpoint has run 20 consultant sessions today', retryAfterSeconds: 10 }),
    engine: fake.engine,
  });
  assert.equal(charged, 1);
  assert.equal(refused.payload.error.code, -32000);
  assert.equal(refused.payload.error.data[0].metadata.tier, 'session');
  for (const door of ['https://www.mattpyle.com/mcp', `{"skill":"${AUDIT_SKILL_ID}"}`, `{"skill":"${ASK_SKILL_ID}"}`]) {
    assert.ok(refused.payload.error.message.includes(door), door);
  }
  assert.deepEqual(fake.calls, [], 'no silent fall back to another skill, and no start');
});

test('one send, no metadata: the task comes back completed, with the answer as its artifact', async () => {
  const fake = fakeEngine(open());
  const ok = await rpc(A2A_METHOD, message('Check example.com'), { checkLimit: allow, engine: fake.engine, ...fakeClock() });
  const task = ok.payload.result.task;
  assert.equal(ok.outcome, 'ok/consultant-start/completed');
  assert.equal(task.id, T1);
  assert.equal(task.contextId, ID, 'the context is the session');
  assert.equal(task.status.state, 'TASK_STATE_COMPLETED');
  assert.equal(task.status.message, undefined, 'a completed task carries its answer once, in the artifact');
  assert.equal(task.artifacts.length, 1);
  assert.equal(task.artifacts[0].name, 'answer');
  assert.equal(task.artifacts[0].artifactId, `${T1}-answer`);
  assert.deepEqual(task.artifacts[0].parts, [{ text: 'The answer.', mediaType: 'text/markdown' }]);
  assert.deepEqual(task.metadata, { skill: CONSULTANT_SKILL_ID, workflowId: ID, turn: 1 });
  assert.deepEqual(fake.calls.map(([kind]) => kind), ['start', 'read']);
});

test('a send waits for its turn by reading, up to the budget, and then returns working', async () => {
  const fake = fakeEngine(open({ status: status({ turn_active: true }), session: session({ turns: 1, lastReply: null, replies: [] }) }));
  const time = fakeClock();
  const slow = await rpc(A2A_METHOD, message('Check example.com'), { checkLimit: allow, engine: fake.engine, clock: time.clock, startedAt: time.clock.now() });
  const task = slow.payload.result.task;
  assert.equal(task.status.state, 'TASK_STATE_WORKING');
  assert.equal(task.id, T1);
  assert.match(task.status.message.parts[0].text, new RegExp(`Poll GetTask with id "${T1}"`));
  assert.equal(task.artifacts, undefined);
  const reads = fake.calls.filter(([kind]) => kind === 'read');
  assert.ok(reads.length > 10, 'it kept reading');
  assert.ok(time.sleeps.every((ms) => ms === WAIT_INTERVAL_MS));
  assert.ok(time.sleeps.length * WAIT_INTERVAL_MS < WAIT_BUDGET_MS, 'the waiting stays inside the budget');
  assert.ok(reads.every(([, , within]) => within > 0 && within <= WAIT_BUDGET_MS), 'each read is told the time left');
  assert.ok(reads.at(-1)[2] < reads[0][2]);

  const late = fakeEngine(open({ status: status({ turn_active: true }), session: session({ turns: 1, lastReply: null, replies: [] }) }));
  const clock2 = fakeClock();
  const startedAt = clock2.clock.now();
  clock2.advance(WAIT_BUDGET_MS);
  const spent = await rpc(A2A_METHOD, message('hi'), { checkLimit: allow, engine: late.engine, clock: clock2.clock, startedAt });
  assert.equal(spent.payload.result.task.status.state, 'TASK_STATE_WORKING');
  assert.deepEqual(late.calls.map(([kind]) => kind), ['start'], 'no time left, so no read');
});

test('the wait ends as soon as the turn does: an answer, a question or an approval request', async () => {
  const readings = [
    open({ status: status({ turn_active: true }), session: session({ turns: 1, lastReply: null, replies: [] }) }),
    open({ status: status({ turn_active: true }), session: session({ turns: 1, lastReply: null, replies: [] }) }),
    open({ status: status({ turn_active: true, pending_approvals: [{ tool_id: 't2', tool_input: { url: 'example.com' } }] }), session: session({ turns: 1, lastReply: null, replies: [] }) }),
  ];
  const fake = fakeEngine(() => readings.shift());
  const time = fakeClock();
  const result = await rpc(A2A_METHOD, message('Deep audit example.com'), { checkLimit: allow, engine: fake.engine, clock: time.clock });
  const task = result.payload.result.task;
  assert.equal(task.status.state, 'TASK_STATE_INPUT_REQUIRED');
  assert.equal(task.metadata.awaiting, 'approval');
  assert.match(task.status.message.parts[0].text, /deep audit of example\.com/);
  assert.equal(time.sleeps.length, 2);
});

test('a caller that asks for an immediate return gets working at once, in either dialect', async () => {
  assert.equal(wantsImmediateReturn({ configuration: { returnImmediately: true } }), true);
  assert.equal(wantsImmediateReturn({ configuration: { blocking: false } }), true);
  for (const params of [{}, { configuration: {} }, { configuration: { blocking: true } }, { configuration: { returnImmediately: false } }, { configuration: 'x' }]) {
    assert.equal(wantsImmediateReturn(params), false, JSON.stringify(params));
  }
  const fake = fakeEngine(open());
  const result = await rpc(A2A_METHOD, { ...message('hi'), configuration: { returnImmediately: true } }, { checkLimit: allow, engine: fake.engine });
  assert.equal(result.payload.result.task.status.state, 'TASK_STATE_WORKING');
  assert.equal(result.payload.result.task.id, T1);
  assert.deepEqual(fake.calls, [['start', 'hi']], 'no read');
});

test('a read that fails during the wait returns working, because the message is delivered', async () => {
  const fake = fakeEngine(() => { throw new Error('Temporal Cloud did not answer within 6s'); });
  const result = await rpc(A2A_METHOD, message('hi'), { checkLimit: allow, engine: fake.engine, ...fakeClock() });
  assert.equal(result.payload.result.task.status.state, 'TASK_STATE_WORKING');
  assert.equal(result.payload.error, undefined);
});

test('a reply goes where the session is waiting, on the right task, and is never charged', async () => {
  const reading = open({
    status: status({ turn_active: true, pending_callbacks: [{ tool_id: 't1', tool_input: { question: 'Which?' } }] }),
    session: session({ lastReply: null, replies: [] }),
  });
  const fake = fakeEngine(reading);
  const consultant = { checkLimit: async () => assert.fail('a reply is not a new session'), engine: fake.engine, ...fakeClock() };
  const immediate = (text, extra) => ({ ...message(text, extra), configuration: { returnImmediately: true } });

  const answered = await rpc(A2A_METHOD, immediate('example.com', { taskId: T1 }), consultant);
  assert.deepEqual(fake.calls.at(-1), ['answer', ID, 't1', 'example.com']);
  assert.equal(answered.payload.result.task.id, T1);

  reading.status = status({ turn_active: true, pending_approvals: [{ tool_id: 't2', tool_input: { url: 'example.com' } }] });
  const unclear = await rpc(A2A_METHOD, immediate('yes, but another site', { taskId: T1 }), consultant);
  assert.equal(unclear.payload.error.code, -32602);
  await rpc(A2A_METHOD, immediate('no', { taskId: T1 }), consultant);
  assert.deepEqual(fake.calls.at(-1), ['decide', ID, 't2', false]);

  reading.status = status();
  reading.session = session();
  const next = await rpc(A2A_METHOD, immediate('What next?', { contextId: ID }), consultant);
  assert.deepEqual(fake.calls.at(-1), ['send', ID, 'What next?']);
  assert.equal(next.payload.result.task.id, T2, 'the second turn is a new task');
  assert.equal(next.payload.result.task.contextId, ID);
  assert.equal(next.outcome, 'ok/consultant-reply/message');

  reading.status = status({ turn_active: true });
  const busy = await rpc(A2A_METHOD, message('hello?', { contextId: ID }), consultant);
  assert.equal(busy.payload.error.code, -32004);
  assert.equal(fake.calls.at(-1)[0], 'read');
});

test('an approved deep audit is charged once, and one over the limit is declined with the reason', async () => {
  const reading = open({
    status: status({ turn_active: true, pending_approvals: [{ tool_id: 't2', tool_input: { url: 'example.com' } }] }),
    session: session({ lastReply: null, replies: [] }),
  });
  const yes = { ...message('yes', { taskId: T1 }), configuration: { returnImmediately: true } };
  for (const [limit, approved, reason, outcome] of [
    [{ allowed: true }, true, undefined, 'ok/consultant-reply/approval'],
    [{ allowed: false, scope: 'caller', reason: 'this caller has used 2 deep audits today' }, false, 'the deep audit did not run, because this caller has used 2 deep audits today', 'ok/consultant-reply/approval-over-limit'],
  ]) {
    let charged = 0;
    const decided = [];
    const fake = fakeEngine(reading);
    fake.engine.decide = async (...args) => void decided.push(args);
    const result = await rpc(A2A_METHOD, yes, { checkLimit: allow, checkDeepLimit: async () => (charged++, limit), engine: fake.engine, ...fakeClock() });
    assert.equal(charged, 1);
    assert.equal(result.outcome, outcome);
    const [[session, tool, decision, options]] = decided;
    assert.deepEqual([session, tool, decision, options.reason], [ID, 't2', approved, reason]);
  }
});

test('a second turn waits and completes as its own task, and turn 1 still reads back', async () => {
  let sent = false;
  const fake = fakeEngine((calls) => {
    sent ||= calls.some(([kind]) => kind === 'send');
    return open({ session: sent ? twoTurns() : session() });
  });
  const consultant = { checkLimit: async () => assert.fail('not a new session'), engine: fake.engine, ...fakeClock() };
  const second = await rpc(A2A_METHOD, message('What next?', { contextId: ID }), consultant);
  const task = second.payload.result.task;
  assert.equal(task.id, T2);
  assert.equal(task.status.state, 'TASK_STATE_COMPLETED');
  assert.equal(answerOf(task), 'Second answer.');
  assert.equal(task.metadata.turn, 2);

  const first = await rpc('GetTask', { id: T1 }, consultant);
  assert.equal(first.payload.result.id, T1);
  assert.equal(first.payload.result.status.state, 'TASK_STATE_COMPLETED');
  assert.equal(answerOf(first.payload.result), 'The answer.');
  assert.equal(first.payload.result.contextId, ID);
  const bare = await rpc('GetTask', { id: ID }, consultant);
  assert.equal(bare.payload.result.id, ID, 'a bare session id is answered under the id asked for');
  assert.equal(answerOf(bare.payload.result), 'Second answer.', 'and stands for the latest turn');
  const beyond = await rpc('GetTask', { id: consultantTurnTaskId(ID, 3) }, consultant);
  assert.equal(beyond.payload.error.code, -32001);
});

test('a message to a finished task is refused, and told the context id that continues the conversation', async () => {
  for (const [reading, taskId] of [
    [open(), T1],
    [open(), ID],
    [open({ session: twoTurns() }), T1],
    [open({ status: status({ turn_active: true }), session: session({ turns: 2 }) }), T1],
  ]) {
    const fake = fakeEngine(reading);
    const { payload } = await rpc(A2A_METHOD, message('more', { taskId }), { engine: fake.engine });
    assert.equal(payload.error.code, -32004, taskId);
    assert.ok(payload.error.message.includes(`context id "${ID}" and no task id`), payload.error.message);
    assert.deepEqual(fake.calls.map(([kind]) => kind), ['read']);
  }
});

const OWN_CONTEXT = '6ba7b814-9dad-41d1-80b4-00c04fd430c8';

test('a context id of ours is its session, one that is hard to guess has a session of its own, and nothing else has one', () => {
  assert.equal(sessionIdForContext(ID), ID);
  const own = [OWN_CONTEXT, OWN_CONTEXT.replaceAll('-', ''), 'ab12'.repeat(16), `users/matt/sessions/${OWN_CONTEXT}`];
  const sessions = own.map(sessionIdForContext);
  assert.ok(sessions.every(isConsultantSessionId));
  assert.equal(new Set(sessions).size, own.length);
  assert.deepEqual(own.map(sessionIdForContext), sessions);
  const refused = ['1', 'default', 'ctx-from-client', T1, `${ID}x`, '00000000-0000-0000-0000-000000000000', 'f'.repeat(32), OWN_CONTEXT + 'x'.repeat(256)];
  for (const contextId of refused) assert.equal(sessionIdForContext(contextId), null, contextId);
});

test('a context id that is easy to guess is refused, and no other is made up', async () => {
  for (const extra of [{ contextId: 'default' }, { contextId: T1 }, { contextId: 'default', taskId: T1 }]) {
    const fake = fakeEngine(open());
    const { payload } = await rpc(A2A_METHOD, message('hi', extra), { checkLimit: async () => assert.fail('not charged'), engine: fake.engine });
    assert.equal(payload.error.code, -32602);
    assert.equal(payload.error.data[0].fieldViolations[0].field, 'message.contextId');
    assert.deepEqual(fake.calls, []);
  }
});

test('a message to an ended session is refused, and told to send again without the context id', async () => {
  for (const reading of [
    open({ session: session({ ended: { reason: 'cap:turns', turn: 1 } }) }),
    { execution: 'COMPLETED', status: status({ close_reason: 'requested' }), session: session() },
    { execution: 'COMPLETED', status: status({ close_reason: 'idle_timeout_expired' }), session: session() },
  ]) {
    const fake = fakeEngine(reading);
    const result = await rpc(A2A_METHOD, message('more', { contextId: ID }), { checkLimit: async () => assert.fail('not charged'), engine: fake.engine });
    assert.equal(result.payload.error.code, -32004);
    assert.match(result.payload.error.message, /no context id and no task id/);
    assert.deepEqual(fake.calls.map(([kind]) => kind), ['read']);
  }
});

test('a session that cannot be read is an error that keeps the task id, never completed or submitted', async () => {
  for (const [execution, text] of [['RUNNING', UNAVAILABLE_TASK_TEXT], ['COMPLETED', CLOSED_UNREADABLE_TEXT], ['CANCELLED', CLOSED_UNREADABLE_TEXT]]) {
    const queried = [];
    const cancelled = [];
    const handle = {
      describe: async () => ({ type: CONSULTANT_WORKFLOW_TYPE, status: { name: execution }, historyLength: 40 }),
      query: async (name) => {
        queried.push(name);
        throw new Error('[TMPRL1100] Nondeterminism error');
      },
      cancel: async () => void cancelled.push(execution),
    };
    const engine = createConsultantEngine(async () => ({ workflow: { getHandle: () => handle } }));
    const consultant = { checkLimit: allow, engine };
    const read = await rpc('GetTask', { id: T1 }, consultant);
    assert.deepEqual(queried, ['agent_status', CONSULTANT_SESSION_QUERY]);
    assert.equal(read.payload.error.code, -32603, execution);
    assert.equal(read.payload.error.message, text);
    assert.equal(read.payload.error.data[0].metadata.taskId, T1);
    assert.doesNotMatch(JSON.stringify(read.payload), /TMPRL1100/);
    assert.match(read.detail, /TMPRL1100/);

    const sent = await rpc(A2A_METHOD, message('more', { contextId: ID }), consultant);
    assert.equal(sent.payload.error.code, execution === 'RUNNING' ? -32603 : -32004);

    const cancel = await rpc('CancelTask', { id: T1 }, consultant);
    assert.deepEqual(cancelled, execution === 'RUNNING' ? ['RUNNING'] : [], 'a cancel needs no worker');
    assert.equal(cancel.payload.error.code, execution === 'RUNNING' ? -32603 : -32002);
    if (execution === 'RUNNING') assert.equal(cancel.payload.error.message, CANCEL_SENT_TEXT);
  }
});

test('the session is read after the status, so an idle status is never paired with a reply not yet written', async () => {
  let answered = false;
  const handle = {
    describe: async () => ({ type: CONSULTANT_WORKFLOW_TYPE, status: { name: 'RUNNING' }, historyLength: 40 }),
    query: async (name) => {
      if (name === CONSULTANT_SESSION_QUERY) return answered ? session() : session({ lastReply: null, replies: [] });
      await new Promise((resolve) => setImmediate(resolve));
      answered = true;
      return status();
    },
  };
  const reading = await createConsultantEngine(async () => ({ workflow: { getHandle: () => handle } })).read(ID);
  assert.equal(consultantTurnFor(reading, 1).answer, 'The answer.');
});

test('the history length and a cancel request tell a session no worker has taken from one that is only unreadable', async () => {
  const readWith = async (description) => {
    const handle = {
      describe: async () => ({ type: CONSULTANT_WORKFLOW_TYPE, status: { name: 'RUNNING' }, ...description }),
      query: async () => { throw new Error('no worker'); },
    };
    return createConsultantEngine(async () => ({ workflow: { getHandle: () => handle } })).read(ID);
  };
  const raw = { workflowExtendedInfo: { cancelRequested: true } };
  assert.equal((await readWith({ historyLength: 2 })).neverTaken, true);
  assert.equal((await readWith({ historyLength: 3 })).neverTaken, undefined);
  const cancelled = await readWith({ historyLength: 3, raw });
  assert.equal(cancelled.neverTaken, true);
  assert.equal(cancelled.cancelRequested, true);
  assert.equal((await readWith({ historyLength: 3, status: { name: 'TIMED_OUT' } })).neverTaken, true);
});

test('with no worker a send returns submitted after a few seconds, and says how to read the rest', async () => {
  const fake = fakeEngine(NEVER_TAKEN);
  const { clock, sleeps } = fakeClock();
  const result = await rpc(A2A_METHOD, message('hi'), { checkLimit: allow, engine: fake.engine, clock });
  const task = result.payload.result.task;
  assert.equal(task.status.state, 'TASK_STATE_SUBMITTED');
  assert.match(task.status.message.parts[0].text, new RegExp(`Poll GetTask with id "${T1}"`));
  const waited = sleeps.reduce((sum, ms) => sum + ms, 0);
  assert.ok(waited >= WORKER_BUDGET_MS && waited < WORKER_BUDGET_MS + 2 * WAIT_INTERVAL_MS, String(waited));
});

test('a start whose reply was lost names the task the message may have made', async () => {
  const fake = fakeEngine(open());
  fake.engine.start = async () => { throw Object.assign(new Error('deadline at example-ns.zz99q'), { maybeStarted: ID }); };
  const { payload, outcome } = await rpc(A2A_METHOD, message('hi'), { checkLimit: allow, engine: fake.engine });
  assert.equal(outcome, 'consultant-unavailable/start');
  assert.match(payload.error.message, new RegExp(`Poll GetTask with id "${T1}"`));
  assert.equal(payload.error.data[0].metadata.taskId, T1);
  assert.doesNotMatch(JSON.stringify(payload), /zz99q/);
});

test('the ids of a message must agree with each other and with the session', async () => {
  const other = consultantTaskIdFor('11111111-d9cb-469f-a165-70867728950e');
  const asking = open({
    status: status({ turn_active: true, pending_callbacks: [{ tool_id: 't1', tool_input: { question: 'Which?' } }] }),
    session: session({ turns: 2 }),
  });
  const cases = [
    [{ taskId: 42 }, -32602, 'message.taskId'],
    [{ contextId: { id: ID } }, -32602, 'message.contextId'],
    [{ taskId: T1, contextId: other }, -32602, 'message.contextId'],
    [{ taskId: T2, contextId: OWN_CONTEXT }, -32602, 'message.contextId'],
    [{ taskId: T1 }, -32004],
    [{ taskId: consultantTurnTaskId(ID, 99) }, -32001],
  ];
  for (const [extra, code, field] of cases) {
    const fake = fakeEngine(asking);
    const { payload } = await rpc(A2A_METHOD, message('yes', extra), { checkLimit: async () => assert.fail('no session starts'), engine: fake.engine });
    assert.equal(payload.error?.code, code, JSON.stringify(extra));
    if (field) assert.equal(payload.error.data[0].fieldViolations[0].field, field);
    assert.ok(fake.calls.every(([kind]) => kind === 'read'), 'nothing is delivered');
  }
  const fake = fakeEngine(asking);
  const right = { ...message('example.com', { taskId: T2, contextId: ID }), configuration: { returnImmediately: true } };
  assert.equal((await rpc(A2A_METHOD, right, { engine: fake.engine })).payload.result.task.id, T2);
});

test('a busy session names the task that is running', async () => {
  const fake = fakeEngine(open({ status: status({ turn_active: true }), session: session({ turns: 2 }) }));
  const { payload } = await rpc(A2A_METHOD, message('hello?', { taskId: T2 }), { engine: fake.engine });
  assert.equal(payload.error.code, -32004);
  assert.ok(payload.error.message.includes(`"${T2}"`));
  assert.equal(payload.error.data[0].metadata.taskId, T2);
});

const LONG_ID = '5b0f1f0e-3a52-4c56-9d1b-0c6a5a4d2f11';
const DERIVED = '22222222-d9cb-469f-a165-70867728950e';

function retriesWith(found = {}) {
  const seen = [];
  return {
    seen,
    retries: {
      sessionUuidFor: (verdict, sent) => (seen.push(['uuid', sent]), DERIVED),
      mayLookUp: () => found.mayLookUp ?? true,
      refund: async (verdict) => void seen.push(['refund', verdict]),
    },
  };
}

test('a repeated first message returns the first task, and its charge is refunded', async () => {
  const verdict = { allowed: true };
  for (const reused of [undefined, true]) {
    const fake = fakeEngine(open());
    fake.engine.start = async (text, options) => (fake.calls.push(['start', text, options]), { workflowId: ID, ...(reused ? { reused } : {}) });
    const { seen, retries } = retriesWith();
    const result = await rpc(A2A_METHOD, message('hi', { messageId: LONG_ID }), { checkLimit: async () => verdict, engine: fake.engine, retries, ...fakeClock() });
    assert.deepEqual(fake.calls[0], ['start', 'hi', { workflowId: consultantTaskIdFor(DERIVED) }]);
    assert.equal(result.payload.result.task.id, T1);
    assert.equal(result.outcome, reused ? 'ok/consultant-retry' : 'ok/consultant-start/completed');
    assert.deepEqual(seen.slice(1), reused ? [['refund', verdict]] : []);
  }
});

test('a caller over the limit still finds the session of a message it already sent', async () => {
  const refused = { allowed: false, scope: 'caller', reason: 'used up', retryAfterSeconds: 9 };
  for (const [exists, mayLookUp, found] of [[true, true, true], [false, true, false], [true, false, false]]) {
    const fake = fakeEngine((calls) => open());
    fake.engine.exists = async () => exists;
    fake.engine.read = async () => open();
    const { payload } = await rpc(A2A_METHOD, message('hi', { messageId: LONG_ID }), {
      checkLimit: async () => refused, engine: fake.engine, retries: retriesWith({ mayLookUp }).retries, ...fakeClock(),
    });
    if (found) assert.equal(payload.result.task.id, `${consultantTaskIdFor(DERIVED)}-t1`);
    else assert.equal(payload.error.code, -32000);
    assert.deepEqual(fake.calls, [], 'nothing starts');
  }
});

test('a repeated follow-up returns its own turn, whatever the session is doing now', async () => {
  const busy = open({ status: status({ turn_active: true }), session: session({ turns: 2 }) });
  const ended = { execution: 'COMPLETED', status: status({ close_reason: 'idle_timeout_expired' }), session: twoTurns() };
  const cases = [
    [busy, { turn_number: 2 }, { contextId: ID }, T2],
    [ended, { turn_number: 2 }, { contextId: ID }, T2],
    [open({ session: twoTurns() }), { tool_id: 't1', accepted: true }, { taskId: T1 }, T1],
    [open({ session: twoTurns() }), { tool_id: 't1', accepted: true }, { contextId: ID }, T2],
  ];
  for (const [reading, before, extra, expected] of cases) {
    const fake = fakeEngine(reading);
    const asked = [];
    fake.engine.sentBefore = async (...args) => (asked.push(args), before);
    const params = { ...message('What next?', { messageId: LONG_ID, ...extra }), configuration: { returnImmediately: true } };
    const result = await rpc(A2A_METHOD, params, { engine: fake.engine });
    assert.equal(result.payload.result?.task.id, expected, JSON.stringify(result.payload));
    assert.equal(result.outcome, 'ok/consultant-retry');
    assert.equal(asked[0][0], ID);
    assert.ok(fake.calls.every(([kind]) => kind === 'read'), 'nothing is sent again');
  }
});

test('a new follow-up carries an id made from its message, and its turn comes from what the send returned', async () => {
  const ids = [];
  for (const text of ['What next?', 'What next?', 'And then?']) {
    const fake = fakeEngine(open());
    fake.engine.sentBefore = async () => null;
    fake.engine.send = async (session, sent, { updateId }) => (ids.push(updateId), { turn_number: 3 });
    const params = { ...message(text, { messageId: LONG_ID, contextId: ID }), configuration: { returnImmediately: true } };
    const { payload } = await rpc(A2A_METHOD, params, { engine: fake.engine });
    assert.equal(payload.result.task.id, consultantTurnTaskId(ID, 3));
  }
  assert.equal(ids[0], ids[1]);
  assert.notEqual(ids[0], ids[2]);
});

test('an approval in several parts is read from the last one', () => {
  const parts = (...texts) => ({ message: { parts: texts.map((text) => ({ text })) } });
  assert.equal(approvalFrom(parts('For context:', 'yes'), 'For context:\n\nyes'), true);
  assert.equal(approvalFrom(parts('yes', 'but audit example.org'), 'yes\n\nbut audit example.org'), null);
});

test('GetTask and CancelTask refuse a foreign id before the engine is asked', async () => {
  const fake = fakeEngine(null);
  const consultant = { checkLimit: allow, engine: fake.engine };
  const missing = await rpc('GetTask', { id: consultantTaskIdFor('00000000-0000-4000-8000-000000000000') }, consultant);
  assert.equal(missing.payload.error.code, -32001);
  const malformed = await rpc('CancelTask', { id: 'a2a-consultant-nope' }, consultant);
  assert.equal(malformed.payload.error.code, -32001);
  const audit = await rpc('CancelTask', { id: 'steward-audit-example.com-deep-1a2b3c4d' }, consultant);
  assert.equal(audit.payload.error.code, -32002);
  const foreign = await rpc(A2A_METHOD, message('hi', { taskId: 'steward-audit-example.com-deep-1a2b3c4d' }), consultant);
  assert.equal(foreign.payload.error.code, -32004);
  assert.ok(fake.calls.every(([kind]) => kind === 'read'), 'only reads, and only of a well-formed id');
});

test('CancelTask cancels an open turn and its session, and refuses a finished task', async () => {
  const done = fakeEngine(open({ session: twoTurns() }));
  for (const id of [T1, T2, ID]) {
    const result = await rpc('CancelTask', { id }, { checkLimit: allow, engine: done.engine });
    assert.equal(result.payload.error.code, -32002, id);
    assert.equal(done.calls.at(-1)[0], 'read', 'the session stays open');
  }

  const asking = fakeEngine(open({ status: status({ turn_active: true, pending_callbacks: [{ tool_id: 't1', tool_input: { question: 'Which?' } }] }), session: session({ turns: 2 }) }));
  const result = await rpc('tasks/cancel', { id: T2 }, { checkLimit: allow, engine: asking.engine });
  assert.equal(result.payload.result.status.state, 'canceled');
  assert.equal(result.payload.result.kind, 'task', 'the legacy dialect when asked');
  assert.equal(result.payload.result.metadata.session, 'closed');
  assert.deepEqual(asking.calls.at(-1), ['cancel', ID]);

  const closed = fakeEngine({ execution: 'COMPLETED', status: status({ close_reason: 'requested' }), session: twoTurns() });
  const again = await rpc('CancelTask', { id: T1 }, { checkLimit: allow, engine: closed.engine });
  assert.equal(again.payload.error.code, -32002);
  assert.deepEqual(closed.calls.map(([kind]) => kind), ['read']);
});

test('the 0.x dialect: a completed turn carries kind and a text part with its kind', async () => {
  const fake = fakeEngine(open());
  const result = await rpc('message/send', message('hi'), { checkLimit: allow, engine: fake.engine, ...fakeClock() });
  const task = result.payload.result;
  assert.equal(task.kind, 'task');
  assert.equal(task.status.state, 'completed');
  assert.deepEqual(task.artifacts[0].parts, [{ kind: 'text', text: 'The answer.' }]);
});

test('unreachable: a fixed reply, and the error text stays in the log detail', async () => {
  const leak = new Error('Failed to connect to example-ns.zz99q.tmprl.example:7233 in namespace example-ns.zz99q');
  const failing = {
    start: async () => { throw leak; },
    read: async () => { throw leak; },
    cancel: async () => { throw leak; },
  };
  const consultant = { checkLimit: allow, engine: failing };
  const calls = [
    [A2A_METHOD, message('hi'), 'consultant-unavailable/start'],
    ['GetTask', { id: T1 }, 'consultant-unavailable/read'],
    [A2A_METHOD, message('more', { taskId: T1 }), 'consultant-unavailable/read'],
    [A2A_METHOD, message('more', { contextId: ID }), 'consultant-unavailable/read'],
    ['CancelTask', { id: T1 }, 'consultant-unavailable/read'],
  ];
  for (const [method, params, outcome] of calls) {
    const result = await rpc(method, params, consultant);
    const body = JSON.stringify(result.payload);
    const fresh = method === A2A_METHOD && !params.message.taskId && !params.message.contextId;
    assert.equal(result.outcome, outcome);
    assert.equal(result.payload.error.message, fresh ? UNAVAILABLE_TEXT : UNAVAILABLE_TASK_TEXT);
    assert.doesNotMatch(result.payload.error.message, /nothing was changed/i);
    assert.ok(!/zz99q|tmprl|7233|namespace/i.test(body), `${method}: ${body}`);
    assert.match(result.detail, /example-ns\.zz99q/, 'the detail keeps the cause for the log');
  }
  assert.match(UNAVAILABLE_TEXT, /^Steward could not be reached/);

  const fake = fakeEngine(open());
  fake.engine.send = async () => { throw leak; };
  const send = await rpc(A2A_METHOD, message('more', { contextId: ID }), { checkLimit: allow, engine: fake.engine });
  assert.equal(send.outcome, 'consultant-unavailable/send');
  assert.equal(send.payload.error.message, UNAVAILABLE_TASK_TEXT, 'a send that may have landed says to poll first');
  assert.ok(!/zz99q|tmprl/.test(JSON.stringify(send.payload)));
});

test('no handler in the two adapter files puts an error\'s own text into a reply', () => {
  for (const [file, allowed] of [['src/lib/a2a-consultant-skill.mjs', 0], ['src/lib/a2a-consultant-temporal.mjs', 1]]) {
    const source = read(file);
    const echoes = [...source.matchAll(/error\.message|err\.message/g)].length;
    assert.equal(echoes, allowed, file);
  }
});

test('without a Temporal connection a named model skill says it is not configured, and plain text keeps the older routing', async () => {
  const named = await rpc(A2A_METHOD, message('hi', { metadata: { skill: CONSULTANT_SKILL_ID } }), undefined);
  assert.equal(named.outcome, 'consultant-unavailable/not-configured');
  const byId = await rpc('GetTask', { id: T1 }, undefined);
  assert.equal(byId.outcome, 'consultant-unavailable/not-configured');

  const digest = JSON.parse(read('src/data/a2a-digest.json'));
  const plain = await respond(JSON.stringify({ jsonrpc: '2.0', id: 1, method: A2A_METHOD, params: message('What is this site about?') }), {
    digest,
    newId: () => 'id',
  });
  assert.equal(plain.outcome, 'ok/site');
  assert.ok(plain.payload.result.message, 'a direct Message from ask-about-site');
});

async function stream(params, consultant, id = 1) {
  const opened = await respondOrStream(JSON.stringify({ jsonrpc: '2.0', id, method: STREAM_METHOD, params }), {
    digest: {},
    newId: () => `id-${++n}`,
    now: () => '2026-11-13T00:00:00.000Z',
    consultant,
  });
  if (!opened.events) return { reply: opened, events: [] };
  const events = [];
  for (;;) {
    const next = await opened.events.next();
    if (next.done) return { events, outcome: next.value.outcome, detail: next.value.detail };
    events.push(next.value);
  }
}
const kinds = (events) => events.map((event) => (event.error ? 'error' : Object.keys(event.result)[0]));
test('a turn the model could not answer reads failed in the direct reply, the stream and GetTask', async () => {
  const ended = () => open({ session: unavailableSession() });
  const third = consultantTurnTaskId(ID, 3);
  const assertFailed = (task) => {
    assert.equal(task.status.state, 'TASK_STATE_FAILED');
    assert.deepEqual(task.status.message.parts, [{ text: CANNOT, mediaType: 'text/markdown' }]);
    assert.equal(task.artifacts, undefined);
    assert.equal(task.metadata.ended, 'model:unavailable');
    assert.equal(task.metadata.session, 'closed');
  };

  const readings = [open({ session: twoTurns() }), ended()];
  const direct = await rpc(A2A_METHOD, message('three', { contextId: ID }), {
    checkLimit: allow,
    engine: fakeEngine(() => readings.shift() ?? ended()).engine,
    ...fakeClock(),
  });
  assertFailed(direct.payload.result.task);

  const streamed = [open({ session: twoTurns() }), ended()];
  const { events } = await stream(message('three', { contextId: ID }), { checkLimit: allow, engine: fakeEngine(() => streamed.shift() ?? ended()).engine, clock: fakeClock().clock }, 'req-8');
  assert.deepEqual(kinds(events), ['task', 'statusUpdate']);
  assert.equal(events[1].result.statusUpdate.status.state, 'TASK_STATE_FAILED');

  const read = await rpc('GetTask', { id: third }, { checkLimit: allow, engine: fakeEngine(ended()).engine });
  assertFailed(read.payload.result);
  const earlier = await rpc('GetTask', { id: T1 }, { checkLimit: allow, engine: fakeEngine(ended()).engine });
  assert.equal(earlier.payload.result.status.state, 'TASK_STATE_COMPLETED');

  const refused = await rpc(A2A_METHOD, message('four', { contextId: ID }), { checkLimit: async () => assert.fail('not charged'), engine: fakeEngine(ended()).engine });
  assert.equal(refused.payload.error.code, -32004);
  assert.match(refused.payload.error.message, /TASK_STATE_FAILED/);
});

const running = () => open({ status: status({ turn_active: true }), session: session({ turns: 1, lastReply: null, replies: [] }) });

test('a streamed turn: the task at once, then the answer as an artifact and the completed status', async () => {
  const readings = [running(), running(), open()];
  const fake = fakeEngine(() => readings.shift());
  const time = fakeClock();
  const { events, outcome } = await stream(message('Check example.com'), { checkLimit: allow, engine: fake.engine, clock: time.clock }, 'req-7');
  assert.deepEqual(kinds(events), ['task', 'artifactUpdate', 'statusUpdate']);
  assert.equal(outcome, 'stream/ok/consultant-start/completed');
  for (const event of events) {
    assert.equal(event.jsonrpc, '2.0');
    assert.equal(event.id, 'req-7', 'every event answers under the request id, in its own type');
  }

  const task = events[0].result.task;
  assert.equal(task.id, T1);
  assert.equal(task.contextId, ID);
  assert.equal(task.status.state, 'TASK_STATE_WORKING');
  assert.equal(task.artifacts, undefined);
  assert.deepEqual(task.metadata, { skill: CONSULTANT_SKILL_ID, workflowId: ID, turn: 1 });

  const artifact = events[1].result.artifactUpdate;
  assert.equal(artifact.taskId, T1);
  assert.equal(artifact.contextId, ID);
  assert.equal(artifact.lastChunk, true);
  assert.equal(artifact.append, undefined, 'the text arrives whole');
  assert.equal(artifact.artifact.name, 'answer');
  assert.equal(artifact.artifact.artifactId, `${T1}-answer`);
  assert.deepEqual(artifact.artifact.parts, [{ text: 'The answer.', mediaType: 'text/markdown' }]);

  const done = events[2].result.statusUpdate;
  assert.equal(done.taskId, T1);
  assert.equal(done.contextId, ID);
  assert.equal(done.status.state, 'TASK_STATE_COMPLETED');
  assert.equal(done.status.message, undefined, 'the answer is carried once, in the artifact');
  assert.deepEqual(done.metadata, { skill: CONSULTANT_SKILL_ID, workflowId: ID, turn: 1 });
  assert.equal(done.final, undefined, '1.0 has no final flag');

  assert.deepEqual(fake.calls.map(([kind]) => kind), ['start', 'read', 'read', 'read'], 'one start, then reads only');
  assert.equal(time.sleeps.length, 2);
});

test('a streamed turn that ends in a question or an approval request ends input-required, with no artifact', async () => {
  const cases = [
    [{ pending_callbacks: [{ tool_id: 't1', tool_input: { question: 'Which site?' } }] }, 'answer', /Which site\?/],
    [{ pending_approvals: [{ tool_id: 't2', tool_input: { url: 'example.com' } }] }, 'approval', /deep audit of example\.com/],
  ];
  for (const [pending, awaiting, text] of cases) {
    const readings = [running(), open({ status: status({ turn_active: true, ...pending }), session: session({ turns: 1, lastReply: null, replies: [] }) })];
    const fake = fakeEngine(() => readings.shift());
    const { events, outcome } = await stream(message('Can you check my site?'), { checkLimit: allow, engine: fake.engine, ...fakeClock() });
    assert.deepEqual(kinds(events), ['task', 'statusUpdate'], awaiting);
    const update = events[1].result.statusUpdate;
    assert.equal(update.status.state, 'TASK_STATE_INPUT_REQUIRED');
    assert.equal(update.metadata.awaiting, awaiting);
    assert.match(update.status.message.parts[0].text, text);
    assert.equal(update.status.message.taskId, T1);
    assert.equal(outcome, 'stream/ok/consultant-start/input_required');
  }
});

test('a stream ends at the budget with the task still working, and says how to read the rest', async () => {
  const fake = fakeEngine(running());
  const time = fakeClock();
  const { events, outcome } = await stream(message('Check example.com'), { checkLimit: allow, engine: fake.engine, clock: time.clock, startedAt: time.clock.now() });
  assert.deepEqual(kinds(events), ['task', 'statusUpdate']);
  const last = events[1].result.statusUpdate;
  assert.equal(last.status.state, 'TASK_STATE_WORKING');
  assert.match(last.status.message.parts[0].text, new RegExp(`Poll GetTask with id "${T1}"`));
  assert.equal(outcome, 'stream/ok/consultant-start/working/budget');
  assert.ok(time.sleeps.length * WAIT_INTERVAL_MS < WAIT_BUDGET_MS, 'the same budget as the waiting send');
  assert.ok(fake.calls.filter(([kind]) => kind === 'read').every(([, , within]) => within > 0 && within <= WAIT_BUDGET_MS));
});

test('a stream sends nothing but reads after the delivery: no Update while it runs', async () => {
  const fake = fakeEngine(running());
  await stream(message('Check example.com'), { checkLimit: allow, engine: fake.engine, ...fakeClock() });
  const after = fake.calls.slice(1).map(([kind]) => kind);
  assert.equal(fake.calls[0][0], 'start');
  assert.ok(after.length > 10);
  assert.ok(after.every((kind) => kind === 'read'), 'start is the one Update; the rest are describes and Queries');
});

test('a streamed reply goes where the session is waiting, and a second turn is its own task', async () => {
  const asking = open({ status: status({ turn_active: true, pending_callbacks: [{ tool_id: 't1', tool_input: { question: 'Which site?' } }] }), session: session({ turns: 1, lastReply: null, replies: [] }) });
  const readings = [asking, running(), open()];
  const fake = fakeEngine(() => readings.shift());
  const answered = await stream(message('example.com', { taskId: T1 }), { checkLimit: async () => assert.fail('a reply is not charged'), engine: fake.engine, ...fakeClock() });
  assert.deepEqual(kinds(answered.events), ['task', 'artifactUpdate', 'statusUpdate']);
  assert.equal(answered.events[0].result.task.id, T1);
  assert.equal(answered.outcome, 'stream/ok/consultant-reply/answer/completed');
  assert.deepEqual(fake.calls.find(([kind]) => kind === 'answer'), ['answer', ID, 't1', 'example.com']);

  const next = [open(), open({ status: status({ turn_active: true }), session: session({ turns: 2 }) }), open({ session: twoTurns() })];
  const second = fakeEngine(() => next.shift());
  const turn2 = await stream(message('And then?', { contextId: ID }), { checkLimit: allow, engine: second.engine, ...fakeClock() });
  assert.equal(turn2.events[0].result.task.id, T2);
  assert.equal(turn2.events[1].result.artifactUpdate.artifact.parts[0].text, 'Second answer.');
  assert.equal(turn2.events[2].result.statusUpdate.taskId, T2);
});

test('returnImmediately has no effect on a streaming send', async () => {
  const fake = fakeEngine(open());
  const { events, outcome } = await stream({ ...message('hi'), configuration: { returnImmediately: true } }, { checkLimit: allow, engine: fake.engine });
  assert.deepEqual(kinds(events), ['task', 'artifactUpdate', 'statusUpdate']);
  assert.equal(outcome, 'stream/ok/consultant-start/completed');
});

test('a finished turn reads the same every time, and carries no invented time', async () => {
  let clock = 0;
  const read = async (reading) => {
    const { payload } = await respond(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'GetTask', params: { id: T1 } }), {
      digest: {},
      newId: () => `id-${++n}`,
      now: () => new Date((clock += 1000)).toISOString(),
      consultant: { checkLimit: allow, engine: fakeEngine(reading).engine },
    });
    return payload.result;
  };
  for (const reading of [open(), { execution: 'CANCELLED', status: status(), session: UNSTARTED }, { execution: 'TIMED_OUT', status: status(), session: UNSTARTED }]) {
    const first = await read(reading);
    assert.deepEqual(await read(reading), first, first.status.state);
    assert.equal(first.status.timestamp, undefined);
  }
  const working = open({ status: status({ turn_active: true }), session: session({ lastReply: null, replies: [] }) });
  assert.ok((await read(working)).status.timestamp, 'an open turn says when it was read');
});

for (const field of ['taskPushNotificationConfig', 'pushNotificationConfig']) {
  test(`a message with ${field} is refused before anything starts`, async () => {
    const fake = fakeEngine(open());
    const params = { ...message('hi'), configuration: { [field]: { url: 'https://example.com/hook' } } };
    const plain = await rpc(A2A_METHOD, params, { checkLimit: allow, engine: fake.engine });
    assert.equal(plain.payload.error.code, -32003);
    assert.equal(plain.outcome, 'push-not-supported/in-message');
    assert.ok(plain.payload.error.message.includes(`configuration.${field}`));
    assert.deepEqual(fake.calls, []);
    const none = await rpc(A2A_METHOD, { ...message('hi'), configuration: { [field]: null } }, { checkLimit: allow, engine: fake.engine });
    assert.equal(none.payload.error, undefined);
  });
}

test('SubscribeToTask says when a task does not exist, and is unsupported for one that does', async () => {
  const consultant = { checkLimit: allow, engine: fakeEngine(open()).engine };
  const known = await rpc('SubscribeToTask', { id: T1 }, consultant);
  assert.equal(known.payload.error.code, -32004);
  assert.match(known.payload.error.message, /GetTask/);
  for (const id of [`${ID}-t9`, consultantTaskIdFor('00000000-0000-4000-8000-000000000000'), 'nothing']) {
    assert.equal((await rpc('SubscribeToTask', { id }, consultant)).payload.error.code, -32001, id);
  }
});

test('a refusal on a streaming send is one error event, the same error the waiting send returns', async () => {
  const refuse = async () => ({ allowed: false, scope: 'caller', reason: 'this caller has used 3 consultant sessions today', retryAfterSeconds: 60, limit: 3 });
  const limited = await stream(message('hi'), { checkLimit: refuse, engine: fakeEngine(open()).engine });
  const plain = await rpc(A2A_METHOD, message('hi'), { checkLimit: refuse, engine: fakeEngine(open()).engine });
  assert.deepEqual(kinds(limited.events), ['error']);
  assert.deepEqual(limited.events[0], plain.payload);
  assert.equal(limited.outcome, 'stream/rate-limited/session/caller');

  const ended = { execution: 'COMPLETED', status: status({ close_reason: 'requested' }), session: twoTurns() };
  const closed = await stream(message('hi', { contextId: ID }), { checkLimit: allow, engine: fakeEngine(ended).engine });
  assert.deepEqual(kinds(closed.events), ['error']);
  assert.equal(closed.events[0].error.code, -32004);

  const down = fakeEngine(open());
  down.engine.start = async () => { throw new Error('connect ECONNREFUSED my-namespace.tmprl.cloud:7233'); };
  const unreachable = await stream(message('hi'), { checkLimit: allow, engine: down.engine });
  assert.deepEqual(kinds(unreachable.events), ['error']);
  assert.equal(unreachable.events[0].error.message, UNAVAILABLE_TEXT);
  assert.ok(!JSON.stringify(unreachable.events).includes('tmprl'), 'the error text stays out of the stream');
  assert.match(unreachable.detail, /ECONNREFUSED/, 'and goes to the log line');
});

test('a read that fails mid-stream ends it working, because the message is delivered', async () => {
  const fake = fakeEngine(() => { throw new Error('Temporal Cloud did not answer within 6s'); });
  const { events } = await stream(message('hi'), { checkLimit: allow, engine: fake.engine, ...fakeClock() });
  assert.deepEqual(kinds(events), ['task', 'statusUpdate']);
  assert.equal(events[1].result.statusUpdate.status.state, 'TASK_STATE_WORKING');
});

test('a client that has gone away stops the reads at the next step, and nothing is withdrawn', async () => {
  const signal = { aborted: false };
  let reads = 0;
  const fake = fakeEngine(() => {
    reads += 1;
    if (reads === 3) signal.aborted = true;
    return running();
  });
  const { events, outcome } = await stream(message('hi'), { checkLimit: allow, engine: fake.engine, signal, ...fakeClock() });
  assert.deepEqual(kinds(events), ['task'], 'no further event is written to a client that is gone');
  assert.equal(outcome, 'stream/ok/consultant-start/client-gone');
  assert.equal(reads, 3);
  assert.ok(!fake.calls.some(([kind]) => kind === 'close'), 'the session is not closed');
});

test('what is wrong at once is answered as plain JSON, not as a stream', async () => {
  const consultant = { checkLimit: allow, engine: fakeEngine(open()).engine };
  const noText = await stream({ message: { role: 'ROLE_USER', messageId: 'm', parts: [] } }, consultant);
  assert.equal(noText.reply.payload.error.code, -32602);
  assert.equal(noText.reply.outcome, 'stream/invalid-params/no-text');
  const noModel = await stream(message('hi', { metadata: { skill: CONSULTANT_SKILL_ID } }), undefined);
  assert.equal(noModel.reply.payload.error.data[0].reason, 'SKILL_NOT_CONFIGURED');
});

test('the responder routes the reply with the model only when a consultant is configured', () => {
  assert.match(read('src/lib/a2a-responder.mjs'), /routeMessage\(params, text, \{ model: Boolean\(consultant\) \}\)/);
});

test('one session shows one context id on every call: the session id', async () => {
  const fake = fakeEngine(open());
  const deps = { checkLimit: allow, engine: fake.engine, ...fakeClock() };
  const started = await rpc(A2A_METHOD, message('hi'), deps);
  const read1 = await rpc('GetTask', { id: T1 }, deps);
  const next = await rpc(A2A_METHOD, { ...message('more', { contextId: ID }), configuration: { returnImmediately: true } }, deps);
  const contexts = [started.payload.result.task, read1.payload.result, next.payload.result.task].map((task) => task.contextId);
  assert.deepEqual(contexts, [ID, ID, ID]);
  assert.equal(next.payload.result.task.status.message.contextId, ID);
});
