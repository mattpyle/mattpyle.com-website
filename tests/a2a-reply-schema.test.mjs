import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test, { beforeEach, mock } from 'node:test';
import { register } from 'tsx/esm/api';
import { Connection, WorkflowClient, WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError } from '@temporalio/client';
import { AUDIT_WORKFLOW_TYPE } from '@mattpyle/steward/agent-audit/deep-contract';
import { validate } from '../scripts/lib/json-schema.mjs';
import { A2A_METHODS, CANCEL_TASK_METHOD, ERROR_CODES, EXTENDED_CARD_METHOD, GET_TASK_METHOD, LEGACY_CANCEL_TASK_METHODS, LEGACY_GET_TASK_METHODS, LEGACY_METHODS, PUSH_CONFIG_METHODS, STREAM_METHOD, SUBSCRIBE_METHOD } from '../src/lib/a2a-responder.mjs';
import { A2A_ERROR_REASONS } from '../src/lib/a2a-rpc.mjs';
import { DEFAULT_PER_CALLER, DEFAULT_READ_PER_CALLER, DEFAULT_SESSION_PER_CALLER } from '../src/lib/mcp-rate-limit.mjs';
import { answerEveryCommand, installOfflineEdges } from './helpers/offline-edges.mjs';

const schema = JSON.parse(readFileSync(new URL('../scripts/lib/a2a-reply.schema.json', import.meta.url), 'utf8'));

const TEMPORAL = { TEMPORAL_ADDRESS: 'temporal.test:7233', TEMPORAL_NAMESPACE: 'offline', TEMPORAL_API_KEY: 'offline-key' };
const edges = installOfflineEdges({ env: { MCP_AUDIT_RATE_SECRET: 'offline-rate-secret', ...TEMPORAL } });

const AUDIT_ID = 'steward-audit-example.com-deep-1a2b3c4d';
const SESSION = 'a2a-consultant-aaaaaaaa-1111-2222-3333-444444444444';
const TURN = `${SESSION}-t1`;
const REPORT = {
  schemaVersion: 3,
  tool: { name: 'steward-audit', version: '0.2.0' },
  target: { input: 'example.com', origin: 'https://example.com' },
  startedAt: '2026-01-01T00:00:00.000Z',
  durationMs: 1,
  requests: 1,
  categories: [],
  checks: [],
  notes: [],
};

const FAST_AUDIT = Symbol.for('a2a-reply-schema.fast-audit');
const FAST_MODULE = '@mattpyle/steward/agent-audit/fast';
const realFast = new URL('../agents/steward/src/lib/agent-audit/fast.ts', import.meta.url).href;
const stubFast =
  'data:text/javascript,' +
  encodeURIComponent(
    `export * from ${JSON.stringify(realFast)};` +
      `export const runFastAudit = (...args) => globalThis[Symbol.for('a2a-reply-schema.fast-audit')](...args);`
  );

register();
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === FAST_MODULE ? { url: stubFast, shortCircuit: true } : next(specifier, context),
});

const { handlePost } = await import('../src/pages/a2a.ts');
const { consultantEngine, ConsultantNotFound } = await import('../src/lib/a2a-consultant-temporal.mjs');

for (const name of Object.keys(TEMPORAL)) delete process.env[name];
const { handlePost: handlePostWithoutTemporal } = await import('../src/pages/a2a.ts?without-temporal');
Object.assign(process.env, TEMPORAL);

let world;
const fail = (error) => () => {
  throw error;
};

globalThis[FAST_AUDIT] = async () => world.fast();
mock.method(console, 'log', () => {});
mock.method(Connection, 'connect', async () => ({}));
mock.method(WorkflowClient.prototype, 'start', async () => world.startDeep());
mock.method(WorkflowClient.prototype, 'getHandle', () => ({
  describe: async () => world.describe(),
  query: async () => ({ url: 'https://example.com', phase: 'report', result: world.audit.result }),
  result: async () => world.audit.result,
}));
mock.method(WorkflowClient.prototype, 'list', async function* none() {});
mock.method(consultantEngine, 'start', async () => world.startSession());
mock.method(consultantEngine, 'read', async () => (world.readings.length > 1 ? world.readings.shift() : world.readings[0])());
for (const name of ['send', 'answer', 'decide', 'cancel']) mock.method(consultantEngine, name, async () => {});

/** @param {string} [execution] */
const describes = (execution = 'COMPLETED') => () => ({ type: AUDIT_WORKFLOW_TYPE, status: { name: execution }, raw: {} });

/**
 * @param {{ execution?: string, turns?: number, answered?: number, busy?: boolean, question?: string }} [options]
 */
const reading = ({ execution = 'RUNNING', turns = 1, answered = 1, busy = false, question } = {}) => () => {
  const replies = Array.from({ length: answered }, (_, index) => ({ turn: index + 1, text: 'An answer.' }));
  return {
    execution,
    status: {
      turn_active: busy,
      pending_turns: [],
      pending_callbacks: question ? [{ tool_id: 'q1', tool_input: { question } }] : [],
    },
    session: { turns, replies, lastReply: replies.at(-1) ?? null },
  };
};

const resetWorld = () => {
  world?.clock?.mock.restore();
  edges.answerStore = answerEveryCommand;
  world = {
    fast: async () => REPORT,
    startDeep: async () => {},
    describe: describes(),
    audit: { result: REPORT },
    startSession: async () => ({ workflowId: SESSION }),
    readings: [reading()],
  };
};
beforeEach(resetWorld);

/** @param {number} used */
const callersAt = (used) => () => {
  edges.answerStore = (commands) =>
    commands[0][0] === 'INCR' && commands[0][1].startsWith('mcp:')
      ? Response.json([{ result: used }, { result: 1 }])
      : answerEveryCommand(commands);
};

const rpc = (method, params, id = 7) => ({ jsonrpc: '2.0', ...(id === null ? {} : { id }), method, params });
const send = (method, text, skill, { message = {}, configuration } = {}) =>
  rpc(method, {
    message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text }], ...(skill ? { metadata: { skill } } : {}), ...message },
    ...(configuration ? { configuration } : {}),
  });
const ask = (method = 'SendMessage') => send(method, 'What is llms.txt?', 'ask-about-site');
const fast = (method = 'SendMessage') => send(method, 'audit example.com', 'audit-a-site');
const deep = (method = 'SendMessage', options = {}) => send(method, 'deep audit example.com', 'audit-a-site', options);
const consult = (method = 'SendMessage', options = {}) => send(method, 'Review my site', 'consult-on-a-site', options);
const immediately = { configuration: { returnImmediately: true } };
const openTurn = () => {
  world.readings = [reading({ answered: 0, question: 'Which page?' })];
};
const inSession = { message: { contextId: SESSION } };
const task = (method, taskId) => rpc(method, { id: taskId });

/**
 * @typedef {object} Case
 * @property {string} name
 * @property {any} body
 * @property {string} [result]
 * @property {string[]} [events]
 * @property {number} [error]
 * @property {boolean} [empty]
 * @property {() => void} [arrange]
 * @property {typeof handlePost} [route]
 * @property {string | null} [version]
 * @property {string} [query]
 */

/** @type {Case[]} */
const SUCCESSES = [
  { name: 'SendMessage, a question', body: ask(), result: 'SendMessageResponseMessage' },
  { name: 'SendMessage, a fast audit', body: fast(), result: 'SendMessageResponseMessage' },
  { name: 'SendMessage, a deep audit', body: deep(), result: 'SendMessageResponseTask' },
  {
    name: 'SendMessage, a deep audit already started today',
    body: deep(),
    result: 'SendMessageResponseTask',
    arrange: () => {
      world.startDeep = fail(new WorkflowExecutionAlreadyStartedError('started', AUDIT_ID, AUDIT_WORKFLOW_TYPE));
      world.describe = describes('RUNNING');
    },
  },
  { name: 'SendMessage, a new session answered', body: consult(), result: 'SendMessageResponseTask' },
  {
    name: 'SendMessage, an audit answer with its plan',
    body: consult(),
    result: 'SendMessageResponseTask',
    arrange: () => {
      const reply = { turn: 1, text: 'An answer.', plans: [{ site: 'https://example.com', audit: 'fast', fixes: [] }] };
      world.readings = [() => ({ ...reading()(), session: { turns: 1, replies: [reply], lastReply: reply } })];
    },
  },
  { name: 'SendMessage, a new session returned at once', body: consult('SendMessage', immediately), result: 'SendMessageResponseTask' },
  {
    name: 'SendMessage, a reply that ends in a question',
    body: consult('SendMessage', inSession),
    result: 'SendMessageResponseTask',
    arrange: () => {
      world.readings = [reading(), reading({ turns: 2, answered: 1, question: 'Which page?' })];
    },
  },
  { name: 'GetTask, an audit that completed', body: task(GET_TASK_METHOD, AUDIT_ID), result: 'Task' },
  { name: 'GetTask, an audit still running', body: task(GET_TASK_METHOD, AUDIT_ID), result: 'Task', arrange: () => { world.describe = describes('RUNNING'); } },
  { name: 'GetTask, an audit that failed', body: task(GET_TASK_METHOD, AUDIT_ID), result: 'Task', arrange: () => { world.describe = describes('FAILED'); world.audit.result = undefined; } },
  { name: 'GetTask, an audit that was canceled', body: task(GET_TASK_METHOD, AUDIT_ID), result: 'Task', arrange: () => { world.describe = describes('CANCELLED'); world.audit.result = undefined; } },
  { name: 'GetTask, a session turn', body: task(GET_TASK_METHOD, TURN), result: 'Task' },
  { name: 'CancelTask, an open turn', body: task(CANCEL_TASK_METHOD, TURN), result: 'Task', arrange: openTurn },

  { name: 'message/send, a question', body: ask('message/send'), result: 'LegacyMessage' },
  { name: 'message/send, a fast audit', body: fast('message/send'), result: 'LegacyMessage' },
  { name: 'message/send, a deep audit', body: deep('message/send'), result: 'LegacyTask' },
  { name: 'message/send, a new session', body: consult('message/send'), result: 'LegacyTask' },
  { name: 'tasks/get, an audit', body: task('tasks/get', AUDIT_ID), result: 'LegacyTask' },
  { name: 'tasks/get, a session turn', body: task('tasks/get', TURN), result: 'LegacyTask' },
  { name: 'tasks/cancel, an open turn', body: task('tasks/cancel', TURN), result: 'LegacyTask', arrange: openTurn },

  { name: 'stream, a question', body: ask(STREAM_METHOD), events: ['StreamResponseMessage'] },
  { name: 'stream, a fast audit', body: fast(STREAM_METHOD), events: ['StreamResponseMessage'] },
  { name: 'stream, a deep audit', body: deep(STREAM_METHOD), events: ['StreamResponseTask'] },
  { name: 'stream, a session answered', body: consult(STREAM_METHOD), events: ['StreamResponseTask', 'StreamResponseArtifactUpdate', 'StreamResponseStatusUpdate'] },
  { name: 'stream, a session asked to return at once', body: consult(STREAM_METHOD, immediately), events: ['StreamResponseTask', 'StreamResponseArtifactUpdate', 'StreamResponseStatusUpdate'] },
  {
    name: 'stream, a session that cannot be read',
    body: consult(STREAM_METHOD),
    events: ['StreamResponseTask', 'StreamResponseStatusUpdate'],
    arrange: () => {
      world.readings = [() => {
        const afterTheBudget = Date.now() + 60_000;
        world.clock = mock.method(Date, 'now', () => afterTheBudget);
        throw new Error('gone');
      }];
    },
  },
];

/** @type {Case[]} */
const ERRORS = [
  { name: 'a body that is not JSON', body: '{', error: ERROR_CODES.parse },
  { name: 'a batch', body: [ask()], error: ERROR_CODES.invalidRequest },
  { name: 'a number for a request', body: '1', error: ERROR_CODES.invalidRequest },
  { name: 'an envelope with no jsonrpc', body: { id: 1, method: 'SendMessage' }, error: ERROR_CODES.invalidRequest },
  { name: 'an unknown method', body: rpc('NoSuchMethod', {}), error: ERROR_CODES.methodNotFound },
  { name: 'SubscribeToTask', body: task(SUBSCRIBE_METHOD, TURN), error: ERROR_CODES.unsupportedOperation },
  { name: 'SubscribeToTask of an unknown task', body: task(SUBSCRIBE_METHOD, 'nothing'), error: ERROR_CODES.taskNotFound },
  { name: 'ListTasks', body: rpc('ListTasks', {}), error: ERROR_CODES.unsupportedOperation },
  { name: 'an envelope with no id and no jsonrpc', body: { method: 'SendMessage' }, error: ERROR_CODES.invalidRequest },
  { name: 'a message with a push notification config', body: consult('SendMessage', { configuration: { taskPushNotificationConfig: { url: 'https://example.com/hook' } } }), error: ERROR_CODES.pushNotificationNotSupported },
  { name: 'a message to an audit', body: consult('SendMessage', { message: { taskId: AUDIT_ID } }), error: ERROR_CODES.unsupportedOperation },
  { name: 'a version this endpoint does not speak', body: ask(), version: '99.0', error: ERROR_CODES.versionNotSupported },
  { name: 'stream, a version this endpoint does not speak', body: ask(STREAM_METHOD), version: '99.0', error: ERROR_CODES.versionNotSupported },
  ...PUSH_CONFIG_METHODS.map((method) => ({ name: method, body: rpc(method, { taskId: TURN }), error: ERROR_CODES.pushNotificationNotSupported })),
  { name: EXTENDED_CARD_METHOD, body: rpc(EXTENDED_CARD_METHOD, {}), error: ERROR_CODES.unsupportedOperation },
  { name: 'only a file', body: rpc('SendMessage', { message: { parts: [{ raw: 'dGNr', mediaType: 'application/x-unsupported' }] } }), error: ERROR_CODES.contentTypeNotSupported },
  { name: 'only a 0.3 file', body: rpc('message/send', { message: { parts: [{ kind: 'file', file: { uri: 'https://example.com/a' } }] } }), error: ERROR_CODES.contentTypeNotSupported },
  { name: 'stream, only data', body: rpc(STREAM_METHOD, { message: { parts: [{ data: { site: 'example.com' } }] } }), error: ERROR_CODES.contentTypeNotSupported },
  { name: 'no params', body: rpc('SendMessage'), error: ERROR_CODES.invalidParams },
  { name: 'no text', body: rpc('SendMessage', { message: { parts: [] } }), error: ERROR_CODES.invalidParams },
  { name: 'an audit with no target', body: send('SendMessage', 'audit', 'audit-a-site'), error: ERROR_CODES.invalidParams },
  { name: 'an audit of a target that is not a site', body: send('SendMessage', 'audit', undefined, { message: { metadata: { skill: 'audit-a-site', target: 'ftp://example.com' } } }), error: ERROR_CODES.invalidParams },
  { name: 'GetTask with no task id', body: rpc(GET_TASK_METHOD, {}), error: ERROR_CODES.invalidParams },
  { name: 'CancelTask with no task id', body: rpc(CANCEL_TASK_METHOD, {}), error: ERROR_CODES.invalidParams },
  { name: 'a message over the length limit', body: send('SendMessage', 'a'.repeat(4001), 'consult-on-a-site'), error: ERROR_CODES.invalidParams },
  {
    name: 'neither yes nor no to an approval',
    body: consult('SendMessage', inSession),
    error: ERROR_CODES.invalidParams,
    arrange: () => {
      world.readings = [() => ({ execution: 'RUNNING', status: { pending_approvals: [{ tool_id: 'a1', tool_input: {} }] }, session: { turns: 1 } })];
    },
  },
  { name: 'an audit over the limit', body: fast(), error: ERROR_CODES.serverError, arrange: callersAt(DEFAULT_PER_CALLER + 1) },
  { name: 'a read over the limit', body: task(GET_TASK_METHOD, AUDIT_ID), error: ERROR_CODES.serverError, arrange: callersAt(DEFAULT_READ_PER_CALLER + 1) },
  { name: 'a new session over the limit', body: consult(), error: ERROR_CODES.serverError, arrange: callersAt(DEFAULT_SESSION_PER_CALLER + 1) },
  { name: 'GetTask of a malformed id', body: task(GET_TASK_METHOD, 'nothing'), error: ERROR_CODES.taskNotFound },
  { name: 'GetTask of an unknown session', body: task(GET_TASK_METHOD, TURN), error: ERROR_CODES.taskNotFound, arrange: () => { world.readings = [fail(new ConsultantNotFound(SESSION))]; } },
  { name: 'GetTask of an unknown audit', body: task(GET_TASK_METHOD, AUDIT_ID), error: ERROR_CODES.taskNotFound, arrange: () => { world.describe = fail(new WorkflowNotFoundError('gone', AUDIT_ID, undefined)); } },
  { name: 'CancelTask of an audit', body: task(CANCEL_TASK_METHOD, AUDIT_ID), error: ERROR_CODES.taskNotCancelable },
  { name: 'CancelTask of a finished task', body: task(CANCEL_TASK_METHOD, TURN), error: ERROR_CODES.taskNotCancelable },
  { name: 'a message to a finished task', body: consult('SendMessage', { message: { taskId: TURN } }), error: ERROR_CODES.unsupportedOperation },
  { name: 'a context id that is easy to guess', body: consult('SendMessage', { message: { contextId: 'default' } }), error: ERROR_CODES.invalidParams },
  { name: 'a deep audit that names a conversation', body: deep('SendMessage', { message: { contextId: 'default' } }), error: ERROR_CODES.invalidParams },
  { name: 'CancelTask of an ended session', body: task(CANCEL_TASK_METHOD, TURN), error: ERROR_CODES.taskNotCancelable, arrange: () => { world.readings = [reading({ execution: 'COMPLETED' })]; } },
  { name: 'a message to an ended session', body: consult('SendMessage', inSession), error: ERROR_CODES.unsupportedOperation, arrange: () => { world.readings = [reading({ execution: 'COMPLETED' })]; } },
  { name: 'a message to a busy session', body: consult('SendMessage', inSession), error: ERROR_CODES.unsupportedOperation, arrange: () => { world.readings = [reading({ busy: true })]; } },
  { name: 'a fast audit that does not finish', body: fast(), error: ERROR_CODES.internal, arrange: () => { world.fast = fail(new Error('timed out')); } },
  { name: 'a deep audit that cannot start', body: deep(), error: ERROR_CODES.internal, arrange: () => { world.startDeep = fail(new Error('unreachable')); } },
  { name: 'an audit that cannot be read', body: task(GET_TASK_METHOD, AUDIT_ID), error: ERROR_CODES.internal, arrange: () => { world.describe = fail(new Error('unreachable')); } },
  { name: 'a session that cannot start', body: consult(), error: ERROR_CODES.internal, arrange: () => { world.startSession = fail(new Error('unreachable')); } },
  { name: 'a skill this deployment does not have', body: task(GET_TASK_METHOD, TURN), error: ERROR_CODES.internal, route: handlePostWithoutTemporal },

  { name: 'stream, a message over the length limit', body: send(STREAM_METHOD, 'a'.repeat(4001), 'consult-on-a-site'), error: ERROR_CODES.invalidParams },
  { name: 'stream, an internal error', body: consult(STREAM_METHOD), events: ['JSONRPCError'], error: ERROR_CODES.internal, arrange: () => { world.startSession = async () => null; } },
];

/** @type {Case[]} */
const NOTIFICATIONS = [...A2A_METHODS, ...LEGACY_METHODS, ...LEGACY_GET_TASK_METHODS, ...LEGACY_CANCEL_TASK_METHODS].map(
  (method) => ({
    name: `${method} with no id`,
    body: rpc(method, /task/i.test(method) ? { id: TURN } : ask().params, null),
    empty: true,
  })
);

const CASES = [...SUCCESSES, ...ERRORS, ...NOTIFICATIONS];

/** @param {Case} entry */
async function replyTo({ body, arrange, route = handlePost, version = '1.0', query = '' }) {
  arrange?.();
  const response = await route(
    new Request(`https://site.test/a2a${query}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(version === null ? {} : { 'A2A-Version': version }), 'X-Real-IP': '203.0.113.9' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  );
  const text = await response.text();
  await edges.settle();
  const streamed = response.headers.get('content-type')?.startsWith('text/event-stream') ?? false;
  const payloads = streamed
    ? text.split('\n\n').filter((block) => block.startsWith('data: ')).map((block) => JSON.parse(block.slice(6)))
    : text === '' ? [] : [JSON.parse(text)];
  return { status: response.status, streamed, payloads };
}

/**
 * @param {string} definition
 * @param {unknown} value
 */
function errorsAgainst(definition, value) {
  assert.ok(Object.hasOwn(schema.$defs, definition), `the schema has no definition ${definition}`);
  return validate(value, schema.$defs[definition], schema, '', []);
}

/**
 * @param {string} definition
 * @param {any} payload
 */
function replyErrors(definition, payload) {
  if (definition === 'JSONRPCError') return errorsAgainst('JSONRPCError', payload);
  return [
    ...errorsAgainst('JSONRPCSuccess', payload),
    ...errorsAgainst(definition, payload.result).map((error) => `/result${error}`),
  ];
}

/** @param {Case} entry */
const definitionsOf = ({ events, result, error }) => events ?? (result ? [result] : error ? ['JSONRPCError'] : []);

for (const entry of CASES) {
  test(`${entry.name}: the reply holds to the schema`, async () => {
    const reply = await replyTo(entry);
    if (entry.empty) {
      assert.deepEqual({ status: reply.status, payloads: reply.payloads }, { status: 204, payloads: [] });
      return;
    }
    const definitions = definitionsOf(entry);
    assert.equal(reply.status, 200);
    assert.equal(reply.streamed, entry.events !== undefined);
    assert.equal(reply.payloads.length, definitions.length, JSON.stringify(reply.payloads));
    reply.payloads.forEach((payload, index) => {
      assert.deepEqual(replyErrors(definitions[index], payload), [], JSON.stringify(payload));
    });
    if (entry.error !== undefined) assert.equal(reply.payloads[0].error.code, entry.error);
  });
}

test('an id that is not a string, a number or null is refused with a null id', async () => {
  for (const id of [{ a: 1 }, [1], true]) {
    const { status, payloads } = await replyTo({ name: 'bad id', body: rpc('SendMessage', ask().params, id) });
    assert.equal(status, 200, JSON.stringify(id));
    assert.deepEqual(replyErrors('JSONRPCError', payloads[0]), [], JSON.stringify(id));
    assert.deepEqual(
      [payloads[0].id, payloads[0].error.code, payloads[0].error.data[0].fieldViolations.map((violation) => violation.field)],
      [null, ERROR_CODES.invalidRequest, ['id']],
      JSON.stringify(id)
    );
  }
});

test('a request is answered with no version, a patch version or 0.3, and the version may come in the query', async () => {
  for (const version of [null, '', '1.0', '1.0.1', '0.3']) {
    const { payloads } = await replyTo({ name: 'version', body: ask(), version });
    assert.ok(payloads[0].result?.message, `${version}: ${JSON.stringify(payloads[0].error)}`);
  }
  for (const [query, code] of /** @type {const} */ ([['?A2A-Version=1.0', undefined], ['?A2A-Version=99.0', ERROR_CODES.versionNotSupported]])) {
    const { payloads } = await replyTo({ name: 'version', body: ask(), version: null, query });
    assert.equal(payloads[0].error?.code, code, query);
  }
});

test('a first message sent twice starts one session and keeps one charge', async () => {
  const started = new Set();
  const ids = [];
  consultantEngine.start.mock.mockImplementation(async (text, { workflowId }) => {
    const reused = started.has(workflowId);
    started.add(workflowId);
    ids.push(workflowId);
    return reused ? { workflowId, reused } : { workflowId };
  });
  const body = consult('SendMessage', { message: { messageId: '5b0f1f0e-3a52-4c56-9d1b-0c6a5a4d2f11' } });
  const replies = [];
  const refunds = [];
  for (let i = 0; i < 2; i += 1) {
    edges.storeCalls = [];
    replies.push((await replyTo({ name: 'sent twice', body })).payloads[0].result.task.id);
    refunds.push(edges.storeCalls.flat().filter(([command]) => command === 'DECR').map(([, key]) => key.split(':').slice(2, 4).join(':')));
  }
  consultantEngine.start.mock.mockImplementation(async () => world.startSession());
  assert.equal(started.size, 1);
  assert.ok(ids[0], 'the id is made from the message');
  assert.equal(replies[0], replies[1]);
  assert.deepEqual(refunds, [[], ['session:caller', 'session:global']]);
});

test('text beside a file is refused, because the file would be dropped', async () => {
  const { payloads } = await replyTo({
    name: 'text and a file',
    body: send('SendMessage', '', 'ask-about-site', { message: { parts: [{ raw: 'dGNr', mediaType: 'image/png' }, { text: 'What is llms.txt?' }] } }),
  });
  assert.equal(payloads[0].error?.code, ERROR_CODES.contentTypeNotSupported);
});

test('an error that A2A defines carries its name and domain, and no other error carries the domain', async () => {
  for (const entry of ERRORS) {
    resetWorld();
    const { payloads } = await replyTo(entry);
    const { code, data } = payloads.at(-1).error;
    const reason = A2A_ERROR_REASONS[code];
    if (reason) assert.deepEqual([data[0].reason, data[0].domain], [reason, 'a2a-protocol.org'], entry.name);
    else assert.deepEqual(data.filter((detail) => detail.domain === 'a2a-protocol.org'), [], entry.name);
  }
});

test('every reply kind in the table is validated against a definition the schema holds', () => {
  const unchecked = [...SUCCESSES, ...ERRORS].filter((entry) => {
    const definitions = definitionsOf(entry);
    return definitions.length === 0 || definitions.some((name) => !Object.hasOwn(schema.$defs, name));
  });
  assert.deepEqual(unchecked.map((entry) => entry.name), []);
  assert.deepEqual(CASES.map((entry) => entry.name).filter((name, index, names) => names.indexOf(name) !== index), []);
  assert.deepEqual(CASES.filter((entry) => entry.empty && !NOTIFICATIONS.includes(entry)), []);
});

test('every method the responder answers has a success reply in the table', () => {
  const answered = new Set(SUCCESSES.map((entry) => entry.body.method));
  const methods = [...A2A_METHODS, ...LEGACY_METHODS, ...LEGACY_GET_TASK_METHODS, ...LEGACY_CANCEL_TASK_METHODS];
  assert.deepEqual(methods.filter((method) => !answered.has(method)), []);
});

test('every error code and every stream member is in the table', () => {
  const codes = new Set(ERRORS.map((entry) => entry.error));
  assert.deepEqual(Object.values(ERROR_CODES).filter((code) => !codes.has(code)), []);
  assert.deepEqual([...schema.$defs.RpcError.properties.code.enum].sort(), Object.values(ERROR_CODES).sort());

  const validated = new Set(CASES.flatMap((entry) => entry.events ?? []));
  const members = schema.$defs.StreamResponse.anyOf.map((arm) => arm.$ref.replace('#/$defs/', ''));
  assert.deepEqual(members.filter((name) => !validated.has(name)), []);
});

/**
 * @param {string} name
 * @param {(payload: any) => void} plant
 */
async function planted(name, plant, index = 0) {
  const entry = CASES.find((candidate) => candidate.name === name);
  assert.ok(entry, name);
  const { payloads } = await replyTo(entry);
  plant(payloads[index]);
  return replyErrors(definitionsOf(entry)[index], payloads[index]);
}

test('a planted extra field fails a success reply, a stream event and an error', async () => {
  assert.deepEqual(await planted('GetTask, a session turn', (payload) => { payload.result.status.note = 'x'; }), [
    '/result/status/note: property is not allowed by this schema',
  ]);
  assert.deepEqual(await planted('stream, a session answered', (payload) => { payload.result.artifactUpdate.final = true; }, 1), [
    '/result/artifactUpdate/final: property is not allowed by this schema',
  ]);
  assert.deepEqual(await planted('an unknown method', (payload) => { payload.error.status = 'x'; }), [
    '/error/status: property is not allowed by this schema',
  ]);
});

test('a planted missing field fails a success reply, a stream event and an error', async () => {
  assert.deepEqual(await planted('GetTask, a session turn', (payload) => { delete payload.result.status.state; }), [
    '/result/status: missing required property "state"',
  ]);
  assert.deepEqual(await planted('stream, a session answered', (payload) => { delete payload.result.statusUpdate.contextId; }, 2), [
    '/result/statusUpdate: missing required property "contextId"',
  ]);
  assert.deepEqual(await planted('an unknown method', (payload) => { delete payload.error.message; }), [
    '/error: missing required property "message"',
  ]);
});

const message = { messageId: 'm', role: 'ROLE_AGENT', parts: [{ text: 'x' }] };
const status = { state: 'TASK_STATE_WORKING' };
const artifact = { artifactId: 'a', parts: [{ text: 'x' }] };
const legacyMessage = { kind: 'message', messageId: 'm', role: 'agent', parts: [{ kind: 'text', text: 'x' }] };
const legacyTask = { kind: 'task', id: 't', contextId: 'c', status: { state: 'working' } };

/** @returns {string[]} */
const keywordsIn = (node) => {
  if (Array.isArray(node)) return node.flatMap(keywordsIn);
  if (!node || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([key, value]) =>
    key === 'properties' || key === '$defs' ? Object.values(value).flatMap(keywordsIn) : [key, ...keywordsIn(value)]
  );
};

/** @returns {string[]} */
const namesIn = (node) =>
  node && typeof node === 'object' ? [...Object.keys(node.properties ?? {}), ...Object.values(node).flatMap(namesIn)] : [];

test('narrowing: the names are camelCase only', () => {
  assert.equal(keywordsIn(schema).includes('patternProperties'), false);
  assert.deepEqual(namesIn(schema).filter((name) => name.includes('_')), []);
});

test('narrowing: no annotation is kept, and a timestamp is UTC with a Z', () => {
  const annotations = ['title', 'description', 'default', 'format', 'examples', 'const'];
  assert.deepEqual(keywordsIn(schema).filter((key) => annotations.includes(key)), []);
  assert.deepEqual(errorsAgainst('TaskStatus', { ...status, timestamp: '2026-12-12T09:00:00.000Z' }), []);
  assert.deepEqual(errorsAgainst('TaskStatus', { ...status, timestamp: '2026-12-12T09:00:00.000-07:00' }), [
    `/timestamp: does not match ${schema.$defs.Timestamp.pattern}`,
  ]);
});

test('narrowing: role and state are the named strings only', () => {
  for (const role of ['ROLE_UNSPECIFIED', 0, 'agent']) {
    assert.notDeepEqual(errorsAgainst('Message', { ...message, role }), [], String(role));
  }
  for (const state of ['TASK_STATE_UNSPECIFIED', 0, 'working']) {
    assert.notDeepEqual(errorsAgainst('TaskStatus', { state }), [], String(state));
  }
});

test('narrowing: each REQUIRED field of a2a.proto is required', () => {
  const whole = {
    Task: { id: 't', status },
    TaskStatus: status,
    Message: message,
    Artifact: artifact,
    TaskStatusUpdateEvent: { taskId: 't', contextId: 'c', status },
    TaskArtifactUpdateEvent: { taskId: 't', contextId: 'c', artifact },
  };
  const required = {
    Task: ['id', 'status'],
    TaskStatus: ['state'],
    Message: ['messageId', 'role', 'parts'],
    Artifact: ['artifactId', 'parts'],
    TaskStatusUpdateEvent: ['taskId', 'contextId', 'status'],
    TaskArtifactUpdateEvent: ['taskId', 'contextId', 'artifact'],
  };
  for (const [definition, value] of Object.entries(whole)) {
    assert.deepEqual(errorsAgainst(definition, value), [], definition);
    assert.deepEqual(schema.$defs[definition].required, required[definition], definition);
    for (const name of required[definition]) {
      const without = { ...value };
      delete without[name];
      assert.deepEqual(errorsAgainst(definition, without), [`/: missing required property "${name}"`], `${definition}.${name}`);
    }
  }
});

test('narrowing: a union holds exactly one member', () => {
  const unions = [
    ['SendMessageResponse', { message }, { message, task: { id: 't', status } }],
    ['StreamResponse', { message }, { message, task: { id: 't', status } }],
    ['Part', { text: 'x' }, { text: 'x', data: {} }],
  ];
  for (const [definition, one, two] of unions) {
    assert.deepEqual(errorsAgainst(definition, one), [], definition);
    assert.notDeepEqual(errorsAgainst(definition, two), [], `${definition} with two`);
    assert.notDeepEqual(errorsAgainst(definition, {}), [], `${definition} with none`);
  }
});

test('narrowing: every 0.3 object is closed, and no file part is held', () => {
  const whole = {
    LegacyMessage: legacyMessage,
    LegacyTask: legacyTask,
    LegacyTaskStatus: { state: 'working' },
    LegacyArtifact: { artifactId: 'a', parts: [{ kind: 'text', text: 'x' }] },
    LegacyTextPart: { kind: 'text', text: 'x' },
    LegacyDataPart: { kind: 'data', data: {} },
  };
  for (const [definition, value] of Object.entries(whole)) {
    assert.deepEqual(errorsAgainst(definition, value), [], definition);
    assert.deepEqual(errorsAgainst(definition, { ...value, extra: 1 }), ['/extra: property is not allowed by this schema'], definition);
  }
  assert.notDeepEqual(errorsAgainst('LegacyPart', { kind: 'file', file: { uri: 'https://example.com/a' } }), []);
});

test('an error carries the codes, reasons and domains this endpoint sends, and details are required', () => {
  const info = { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'TASK_NOT_FOUND', domain: 'a2a-protocol.org' };
  const own = { ...info, reason: 'RATE_LIMITED', domain: 'www.mattpyle.com' };
  const error = { code: ERROR_CODES.taskNotFound, message: 'x', data: [info] };
  assert.deepEqual(errorsAgainst('RpcError', error), []);
  assert.deepEqual(errorsAgainst('RpcError', { ...error, code: ERROR_CODES.serverError, data: [own] }), []);
  for (const swapped of [{ ...info, domain: own.domain }, { ...own, domain: info.domain }, { ...info, reason: 'SOMETHING_NEW' }]) {
    assert.notDeepEqual(errorsAgainst('ErrorDetail', swapped), [], JSON.stringify(swapped));
  }
  assert.notDeepEqual(errorsAgainst('RpcError', { ...error, code: -32099 }), []);
  assert.notDeepEqual(errorsAgainst('RpcError', { code: error.code, message: 'x' }), []);
});
