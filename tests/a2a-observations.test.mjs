import assert from 'node:assert/strict';
import test from 'node:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { register } from 'tsx/esm/api';
import { randomBytes } from 'node:crypto';
import { SIGNATURE_AGENT_URL, generateSigningKey, signerFromJwk } from '../agents/steward/src/lib/agent-audit/request-signing.ts';
import signingKeys from '../src/data/steward-signing-keys.json' with { type: 'json' };
import { coverageAliases } from '../src/lib/a2a-admission.mjs';
import { createA2aObserver } from '../src/lib/a2a-observations.mjs';
import { a2aKeyFor } from '../src/lib/agent-hits.mjs';
import { installOfflineEdges } from './helpers/offline-edges.mjs';

const edges = installOfflineEdges({
  env: {
    EBSY_A2A_ENABLED: undefined,
    MCP_AUDIT_RATE_SECRET: 'test-only-rate-secret',
    TEMPORAL_ADDRESS: 'temporal.test:7233',
    TEMPORAL_NAMESPACE: 'offline',
    TEMPORAL_API_KEY: 'offline-key',
  },
});

register();
const { POST, handlePost } = await import('../src/pages/a2a.ts');
const { createConsultantEngine, consultantEngine } = await import('../src/lib/a2a-consultant-temporal.mjs');

const A = 'aaaaaaaa-1111-2222-3333-444444444444';
const B = 'bbbbbbbb-1111-2222-3333-444444444444';
const session = 'a2a-consultant-' + A;
const task = session + '-t1';
const secret = 'CANARY_private_message';
const messageId = 'CANARY_id';
const key = randomBytes(32);
const start = Date.parse('2026-01-01T00:00:00.000Z');

function send(skill = 'consult-on-a-site', extra = {}) {
  return { message: { messageId, role: 'ROLE_USER', parts: [{ text: secret }], metadata: { skill }, ...extra } };
}

function request(method, params) {
  return new Request('https://site.test/a2a', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Real-IP': '203.0.113.9', 'User-Agent': secret },
    body: method === null ? '{' : JSON.stringify({ jsonrpc: '2.0', id: secret, method, params }),
  });
}

async function read(response) {
  return { headers: [...response.headers], status: response.status, body: await response.text() };
}

function fixture(t, observe, state, route = POST) {
  const calls = [];
  const ids = [A, B];
  const workflow = {
    async start(name, options) {
      calls.push(['start', name, options]);
    },
    getHandle(id) {
      return {
        async describe() {
          calls.push(['describe', id]);
          return { type: 'AuditConsultant', status: { name: 'RUNNING' } };
        },
        async query(name) {
          calls.push(['query', id, name]);
          return state(id, name);
        },
        async executeUpdate(name, args) {
          calls.push(['update', id, name, args]);
        },
        async cancel() {
          calls.push(['cancel', id]);
        },
      };
    },
  };
  const engine = createConsultantEngine(async () => /** @type {any} */ ({ workflow }), { newUuid: () => ids.shift() });
  for (const [name, fn] of Object.entries(engine)) t.mock.method(consultantEngine, name, fn);
  const post = (method, params) => {
    const input = request(method, params);
    return observe ? handlePost(input, observe) : route(/** @type {any} */ ({ request: input }));
  };
  return { calls, post };
}

function setup(t) {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'info', () => {});
  t.mock.method(crypto, 'randomUUID', () => '12345678-1111-2222-3333-444444444444');
  t.mock.timers.enable({ apis: ['Date'], now: start });
}

const waiting = { pending_callbacks: [{ tool_id: secret, tool_input: { question: secret } }] };
const finished = { turns: 1, lastReply: { turn: 1, text: secret } };

async function story(t, observe, epoch = start, route = POST) {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  let answered = false;
  const { calls, post } = fixture(t, observe, async (id, name) => {
    if (name === 'agent_status') {
      if (id === session) return answered ? {} : first.promise;
      return second.promise;
    }
    return id === session && !answered ? { turns: 1 } : finished;
  }, route);
  const at = (ms) => t.mock.timers.setTime(epoch + ms);
  at(0);
  const a = await post('SendStreamingMessage', send());
  const aResult = read(a);
  await new Promise(resolve => setImmediate(resolve));
  at(300);
  const b = await post('SendStreamingMessage', send());
  const bResult = read(b);
  await new Promise(resolve => setImmediate(resolve));
  at(1100);
  first.resolve(waiting);
  const responses = [await aResult];
  at(2000);
  second.resolve({});
  responses.push(await bResult);
  at(4000);
  responses.push(await read(await post('SendMessage', { ...send(undefined, { taskId: task }), configuration: { returnImmediately: true } })));
  answered = true;
  for (const ms of [5200, 5400]) {
    at(ms);
    responses.push(await read(await post('GetTask', { id: task })));
  }
  await edges.settle();
  return { calls, responses, counters: edges.storeCalls.splice(0) };
}

const admission = {
  VERCEL: '1',
  VERCEL_ENV: 'production',
  EBSY_A2A_ENABLED: 'true',
  EBSY_A2A_URL: 'https://ebsy-receiver.vercel.app/a2a',
  EBSY_A2A_TOKEN: 'ab'.repeat(32),
  EBSY_A2A_KEY: 'cd'.repeat(32),
};

function identity(id, exp = 2_000_000_000) {
  const body = Buffer.from(JSON.stringify({ id, exp })).toString('base64url');
  return `e30.${body}.c2ln`;
}

function vercelContext(t, current = () => identity('site')) {
  const context = globalThis[Symbol.for('@vercel/request-context')];
  const get = context.get;
  t.mock.method(context, 'get', () => ({ ...get(), headers: { 'x-vercel-oidc-token': current() } }));
}

let configId = 0;
async function configuredPost(overrides = {}) {
  const saved = process.env;
  try {
    process.env = { ...saved, ...admission, ...overrides };
    const route = await import(`../src/pages/a2a.ts?config=${++configId}`);
    return route.POST;
  } finally {
    process.env = saved;
  }
}

test('POST only sends private observations with explicit, complete server configuration', async t => {
  setup(t);
  vercelContext(t);
  const requests = [];
  edges.route(admission.EBSY_A2A_URL, (_, init) => {
    requests.push(init);
    return new Response(null, { status: 204 });
  });
  const baseline = await story(t);
  for (const invalid of [
    { VERCEL_ENV: 'preview' }, { VERCEL: '' }, { EBSY_A2A_URL: 'https://elsewhere.test/a2a' },
    { EBSY_A2A_URL: admission.EBSY_A2A_URL + '/other' },
    { EBSY_A2A_ENABLED: 'false' }, { EBSY_A2A_ENABLED: '1' }, { EBSY_A2A_TOKEN: '' },
    { EBSY_A2A_KEY: 'short' }, { EBSY_A2A_KEY: admission.EBSY_A2A_TOKEN },
    { EBSY_A2A_URL: 'http://admission.test' }, { EBSY_A2A_URL: 'invalid' },
    { EBSY_A2A_URL: 'https://user:pass@admission.test/' },
  ]) {
    const route = await configuredPost(invalid);
    await read(await route({ request: request(null) }));
  }
  await edges.settle();
  edges.storeCalls.length = 0;
  assert.equal(requests.length, 0);
  assert.deepEqual(await story(t, undefined, start, await configuredPost()), baseline);
  assert.equal(requests.length, 12);
  for (const init of requests) {
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + admission.EBSY_A2A_TOKEN);
    assert.equal(new Headers(init.headers).get('x-vercel-trusted-oidc-idp-token'), identity('site'));
    assert.ok(init.signal instanceof AbortSignal);
    const row = JSON.parse(init.body);
    assert.equal(row.v, 1);
    assert.equal(row.origin, 'unknown');
    for (const value of [secret, A, B, '203.0.113.9', identity('site'), admission.EBSY_A2A_TOKEN, admission.EBSY_A2A_KEY]) {
      assert.ok(!init.body.includes(value));
    }
  }
  const rows = requests.map(init => JSON.parse(init.body));
  assert.equal(rows[0].taskRef, rows[10].taskRef);
  assert.notEqual(rows[0].taskRef, rows[1].taskRef);
});

const coverageLines = () => console.info.mock.calls.map(call => {
  assert.equal(call.arguments.length, 1);
  const [line] = call.arguments;
  assert.match(line, /^ebsy-a2a-v2 (signed|other) (state|terminal|poll|end) [a-z]+ e-[0-9a-f]{32} req-[0-9a-f]{32} (ctx-[0-9a-f]{32} task-[0-9a-f]{32}|- -)$/);
  return line;
});
const coverage = () => coverageLines().map(line => line.split(' ').slice(0, 4).join(' '));

test('coverage rejects malformed aliases and withholds unconfirmed or partial links', () => {
  const row = {
    eventId: 'e-' + 'a'.repeat(32), requestId: 'req-' + 'b'.repeat(32), linkEvidence: 'server_resolved',
    conversationRef: 'ctx-' + 'c'.repeat(32), taskRef: 'task-' + 'd'.repeat(32),
  };
  assert.equal(coverageAliases({ ...row, eventId: row.eventId + secret }), undefined);
  assert.equal(coverageAliases({ ...row, requestId: session }), undefined);
  for (const invalid of [{ linkEvidence: 'none' }, { taskRef: task }, { conversationRef: session }, { taskRef: undefined }]) {
    assert.equal(coverageAliases({ ...row, ...invalid }), row.eventId + ' ' + row.requestId + ' - -');
  }
});

test('coverage separates poll traffic and missing terminal states without logging request data', async t => {
  setup(t);
  vercelContext(t);
  const rows = [];
  edges.route(admission.EBSY_A2A_URL, (_, init) => {
    rows.push(JSON.parse(init.body));
    const terminal = rows.at(-1).state === 'completed';
    return new Response(null, { status: terminal ? 429 : 204, headers: { 'x-ebsy-result': terminal ? 'full' : 'admitted' } });
  });
  await story(t, undefined, start, await configuredPost());
  const expected = [];
  for (const [category, count] of Object.entries({ state: 4, terminal: 3, end: 3, poll: 2 })) {
    for (const result of ['eligible', 'attempt', category === 'terminal' ? 'full' : 'accepted']) {
      expected.push(...Array(count).fill(`ebsy-a2a-v2 other ${category} ${result}`));
    }
  }
  assert.deepEqual(coverage().sort(), expected.sort());
  assert.equal(rows.length, 12);
  for (const row of rows) {
    assert.ok(['server_issued', 'server_resolved'].includes(row.linkEvidence));
    const aliases = [row.eventId, row.requestId, row.conversationRef, row.taskRef].join(' ');
    const stages = coverageLines().filter(line => line.endsWith(' ' + aliases)).map(line => line.split(' ')[3]);
    assert.deepEqual(stages, ['eligible', 'attempt', row.state === 'completed' ? 'full' : 'accepted']);
  }
});

test('coverage recognises verified Steward polls even without a session charge', async t => {
  setup(t);
  vercelContext(t, () => undefined);
  const route = await configuredPost();
  edges.route(SIGNATURE_AGENT_URL, () => new Response(null, { status: 404 }));
  const steward = generateSigningKey();
  signingKeys.keys.push(steward.publicJwk);
  t.after(() => signingKeys.keys.pop());
  for (const key of [steward, generateSigningKey()]) {
    const incoming = request('GetTask', { id: 'missing' });
    const headers = signerFromJwk(key.privateJwk).headersFor(new URL(incoming.url), 'POST');
    for (const [name, value] of Object.entries(headers)) incoming.headers.set(name, value);
    await read(await route({ request: incoming }));
    await edges.settle();
  }
  assert.ok(coverageLines().every(line => line.endsWith(' - -')));
  assert.deepEqual(coverage(), ['signed', 'other'].flatMap(origin => [
    `ebsy-a2a-v2 ${origin} poll eligible`, `ebsy-a2a-v2 ${origin} poll noidentity`,
  ]));
});

test('coverage requires receiver evidence for admission and quota loss', async t => {
  setup(t);
  vercelContext(t);
  const route = await configuredPost();
  const baseline = await read(await POST({ request: request(null) }));
  for (const [status, marker, result] of [
    [204, 'duplicate', 'duplicate'], [204, secret, 'unknown'], [429, '', 'unknown'],
    [503, 'closed', 'disabled'], [503, '', 'unknown'], [401, '', 'denied'],
    [409, '', 'conflict'], [410, '', 'expired'], [413, '', 'invalid'], [400, '', 'invalid'],
  ]) {
    console.info.mock.resetCalls();
    edges.route(admission.EBSY_A2A_URL, () => new Response(null, { status, headers: { 'x-ebsy-result': marker } }));
    assert.deepEqual(await read(await route({ request: request(null) })), baseline);
    await edges.settle();
    assert.deepEqual(coverage(), ['eligible', 'attempt', result].map(stage => 'ebsy-a2a-v2 other end ' + stage));
  }
});

test('only the current Vercel request identity reaches the receiver', async t => {
  setup(t);
  const local = new AsyncLocalStorage();
  vercelContext(t, () => local.getStore());
  const seen = [];
  edges.route(admission.EBSY_A2A_URL, (_, init) => {
    seen.push(new Headers(init.headers).get('x-vercel-trusted-oidc-idp-token'));
    return new Response(null, { status: 204 });
  });
  const route = await configuredPost();
  const baseline = await read(await POST({ request: request(null) }));
  const sendWith = token => local.run(token, async () => {
    const incoming = request(null);
    incoming.headers.set('x-vercel-oidc-token', identity('caller'));
    assert.deepEqual(await read(await route({ request: incoming })), baseline);
  });
  const saved = process.env;
  try {
    process.env = { ...saved, VERCEL_OIDC_TOKEN: identity('fallback') };
    await Promise.all([undefined, 'invalid', 'a.b.c', identity('expired', 1), identity('first'), identity('second')].map(sendWith));
    await edges.settle();
    assert.deepEqual(seen.sort(), [identity('first'), identity('second')].sort());
  } finally {
    process.env = saved;
  }
});

test('failed admission never retries or changes replies, counters or Temporal calls', async t => {
  setup(t);
  vercelContext(t);
  const baseline = await story(t);
  let attempts = 0;
  edges.route(admission.EBSY_A2A_URL, () => {
    if (++attempts % 2) throw new Error('offline');
    return new Response(null, { status: 503 });
  });
  assert.deepEqual(await story(t, undefined, start, await configuredPost()), baseline);
  assert.equal(attempts, 12);
  assert.equal(coverage().filter(line => line.endsWith(' error')).length, 6);
});

test('POST returns before admission and shares one pending limit across requests', async t => {
  setup(t);
  vercelContext(t);
  const route = await configuredPost();
  const signals = new Set();
  const deadlines = new Map();
  t.mock.method(AbortSignal, 'timeout', ms => {
    const controller = new AbortController();
    deadlines.set(controller.signal, { controller, ms });
    return controller.signal;
  });
  edges.route(admission.EBSY_A2A_URL, (_, init) => new Promise((_, reject) => {
    signals.add(init.signal);
    init.signal.addEventListener('abort', () => reject(new Error('timeout')));
  }));
  const post = () => route({ request: request(null) }).then(read);
  const baseline = await read(await POST({ request: request(null) }));
  for (let i = 0; i < 33; i++) assert.deepEqual(await post(), baseline);
  assert.equal(signals.size, 32);
  for (const signal of signals) {
    const { controller, ms } = deadlines.get(signal);
    assert.equal(ms, 1500);
    controller.abort();
  }
  await edges.settle();
  for (const [stage, count] of Object.entries({ eligible: 33, attempt: 32, queuedrop: 1, timeout: 32 })) {
    assert.equal(coverage().filter(line => line === 'ebsy-a2a-v2 other end ' + stage).length, count);
  }
});

test('the observer preserves interleaved streams, response bytes, counters and Temporal calls', async t => {
  setup(t);
  const rows = [];
  const off = await story(t);
  const on = await story(t, createA2aObserver({ key, controlled: true, monotonic: Date.now, sink: row => rows.push(row) }));
  assert.deepEqual(on, off);
  assert.equal(rows.length, 12);
  assert.deepEqual(rows.map(row => row.state ?? row.outcome), [
    'working', 'working', 'input_required', 'ok', 'completed', 'ok', 'working', 'ok', 'completed', 'ok', 'completed', 'ok',
  ]);
  assert.equal(new Set(rows.map(row => row.requestId)).size, 5);
  assert.equal(new Set(rows.map(row => row.eventId)).size, 12);
  assert.equal(new Set(rows.map(row => row.conversationRef)).size, 2);
  assert.notEqual(rows[0].conversationRef, rows[1].conversationRef);
  assert.equal(rows[0].taskRef, rows[10].taskRef);
  assert.equal(rows[0].linkEvidence, 'server_issued');
  assert.equal(rows[6].linkEvidence, 'server_resolved');
  assert.equal(rows[8].method, 'GetTask');
  assert.equal(rows[9].seq, 2);
  assert.equal(rows[10].seq, 1);
  assert.equal(on.calls.filter(([name]) => name === 'query').length, 10);
  assert.equal(on.calls.filter(([name]) => name === 'update').length, 1);
  const data = JSON.stringify(rows);
  for (const value of [A, B, secret, messageId, '203.0.113.9', 'https://', 'a2a-consultant-']) assert.ok(!data.includes(value));
});

test('overlapping streams keep their own census hours across UTC midnight', async t => {
  setup(t);
  const epoch = Date.parse('2026-01-01T23:59:59.800Z');
  const baseline = await story(t, undefined, epoch);
  const ends = [];
  const observe = createA2aObserver({ key, sink(row, hour) {
    if (row.kind === 'request_end') ends.push({ row, hour });
  } });
  const observed = await story(t, observe, epoch);
  assert.deepEqual(observed, baseline);
  const streams = observed.counters.flat().filter(([, , field]) => String(field).endsWith('|method|SendStreamingMessage'));
  assert.deepEqual(streams, [
    ['HINCRBY', a2aKeyFor('2026-01-01'), '23|method|SendStreamingMessage', '1'],
    ['HINCRBY', a2aKeyFor('2026-01-02'), '00|method|SendStreamingMessage', '1'],
  ]);
  assert.equal(ends[0].row.observedAt.slice(0, 13), '2026-01-02T00');
  assert.deepEqual(ends.map(end => end.hour), [
    '2026-01-01T23', '2026-01-02T00', '2026-01-02T00', '2026-01-02T00', '2026-01-02T00',
  ]);
  assert.ok(ends.every(({ row }) => !('hour' in row) && !('censusHour' in row)));
  assert.deepEqual(observe.drops(), { observations: 0, waits: 0 });
});

async function compare(t, scenario) {
  const rows = [];
  async function run(observer) {
    const { calls, ...requester } = fixture(t, observer, scenario.state);
    const responses = await scenario.exercise(requester.post);
    await edges.settle();
    return { responses, calls, counters: edges.storeCalls.splice(0) };
  }
  const off = await run();
  const on = await run(createA2aObserver({ key, sink: row => rows.push(row) }));
  assert.deepEqual(on, off);
  return { ...on, rows };
}

test('direct replies, malformed requests and protocol errors never acquire a task', async t => {
  setup(t);
  const { rows, calls } = await compare(t, {
    async exercise(post) {
      return [
        await read(await post('SendMessage', send('ask-about-site', { contextId: session }))),
        await read(await post(null)),
        await read(await post('GetTask', { id: 'not-a-task' })),
        await read(await post('SendStreamingMessage', send(undefined, { taskId: 'bad' }))),
      ];
    },
  });
  assert.deepEqual(calls, []);
  assert.equal(rows[0].skill, 'ask-about-site');
  assert.equal(rows[1].method, 'unknown');
  assert.equal(rows[3].transport, 'sse');
  assert.deepEqual(rows.map(row => row.outcome), ['ok', 'protocol_error', 'protocol_error', 'protocol_error']);
  assert.ok(rows.every(row => row.kind === 'request_end' && row.httpStatus === 200 && row.linkEvidence === 'none'));
  assert.ok(rows.every(row => row.origin === 'unknown' && !('taskRef' in row) && !('conversationRef' in row)));
});

test('legacy tasks, missing turns, session-only IDs and failed session queries keep distinct evidence', async t => {
  setup(t);
  let missing;
  const { rows } = await compare(t, {
    state(id, name) {
      if (name === 'agent_status') return {};
      if (missing) throw new Error(secret);
      return finished;
    },
    async exercise(post) {
      missing = false;
      const replies = [
        await read(await post('tasks/get', { id: task })),
        await read(await post('GetTask', { id: session })),
        await read(await post('GetTask', { id: session + '-t99' })),
      ];
      missing = true;
      replies.push(await read(await post('GetTask', { id: session + '-t99' })));
      return replies;
    },
  });
  assert.equal(rows[0].method, 'GetTask');
  assert.equal(rows[0].state, 'completed');
  assert.equal(rows[0].linkEvidence, 'server_resolved');
  assert.equal(rows[4].outcome, 'protocol_error');
  assert.equal(rows[5].outcome, 'protocol_error');
  assert.ok(rows.slice(2).every(row => row.linkEvidence === 'none'));
  assert.ok(!JSON.stringify(rows).includes(secret));
});

test('task cancellation observes the resolved turn and makes exactly one cancel call', async t => {
  setup(t);
  const { rows, calls } = await compare(t, {
    state: (id, name) => name === 'agent_status' ? waiting : { turns: 1 },
    exercise: async post => read(await post('CancelTask', { id: task })),
  });
  assert.deepEqual(calls.filter(([name]) => name === 'cancel'), [['cancel', session]]);
  assert.equal(rows[0].state, 'canceled');
  assert.equal(rows[0].linkEvidence, 'server_resolved');
  assert.equal(rows[1].outcome, 'ok');
});

test('disconnects skip late stream frames and record one aborted request', async t => {
  setup(t);
  let blocked;
  const { rows } = await compare(t, {
    state: (id, name) => name === 'agent_status' ? blocked.promise : finished,
    async exercise(post) {
      blocked = Promise.withResolvers();
      const response = await post('SendStreamingMessage', send());
      const reader = response.body.getReader();
      const frames = [await reader.read(), await reader.read()];
      await reader.cancel();
      blocked.resolve({});
      await new Promise(resolve => setImmediate(resolve));
      return { frames, status: response.status, headers: [...response.headers] };
    },
  });
  assert.deepEqual(rows.map(row => row.state ?? row.outcome), ['working', 'aborted']);
});

test('unavailable starts stay unknown even when JSON-RPC returns an error', async t => {
  setup(t);
  t.mock.method(consultantEngine, 'start', async () => { throw new Error(secret); });
  const rows = [];
  const observe = createA2aObserver({ key, sink: row => rows.push(row) });
  const response = await read(await handlePost(request('SendMessage', send()), observe));
  assert.equal(response.status, 200);
  assert.ok(JSON.parse(response.body).error);
  assert.deepEqual(rows.map(row => row.outcome), ['unknown']);
  assert.ok(!JSON.stringify(rows).includes(secret));
});

test('a start that no worker has taken reports submitted', async t => {
  setup(t);
  t.mock.method(consultantEngine, 'start', async () => ({ workflowId: session }));
  t.mock.method(consultantEngine, 'read', async () => {
    t.mock.timers.setTime(Date.now() + 10_000);
    return { execution: 'RUNNING', neverTaken: true, status: null, session: null };
  });
  const rows = [];
  const observe = createA2aObserver({ key, sink: row => rows.push(row) });
  for (const method of ['SendMessage', 'SendStreamingMessage']) {
    const response = await read(await handlePost(request(method, send()), observe));
    assert.equal(response.status, 200);
    assert.match(response.body, /TASK_STATE_SUBMITTED/);
  }
  assert.deepEqual(rows.map(row => row.state ?? row.outcome), ['submitted', 'ok', 'working', 'submitted', 'ok']);
  assert.ok(rows.every(row => row.linkEvidence === 'server_issued'));
});

test('every log line about a conversation carries its task and the time taken', async t => {
  setup(t);
  const log = t.mock.method(console, 'log', () => {});
  await story(t);
  const lines = log.mock.calls.map(call => String(call.arguments[0])).filter(line => line.startsWith('[a2a]'));
  assert.equal(lines.length, 5);
  for (const line of lines) {
    assert.match(line, / ms=\d+/);
    assert.match(line, / task="a2a-consultant-[0-9a-f-]{36}-t1"/);
  }
});

test('throwing, rejected, stuck or invalid observers cannot change the response', async t => {
  setup(t);
  const baseline = await story(t);
  for (const sink of [
    () => { throw new Error(secret); },
    () => Promise.reject(new Error(secret)),
    () => new Promise(() => {}),
  ]) {
    assert.deepEqual(await story(t, createA2aObserver({ key, sink })), baseline);
    assert.deepEqual(await story(t, createA2aObserver({ key, sink: () => {}, waitSink: sink })), baseline);
  }
  const broken = () => { throw new Error(secret); };
  assert.deepEqual(await story(t, createA2aObserver({ key, now: broken, sink: broken })), baseline);
  assert.deepEqual(await story(t, createA2aObserver({ key, monotonic: broken, sink: broken })), baseline);
});

test('a stuck sink drops observations beyond its pending limit', async () => {
  let count = 0;
  const observe = createA2aObserver({ key, sink() {
    count += 1;
    return new Promise(() => {});
  } });
  for (let i = 0; i < 100; i++) observe().end(200, 'json', 'ok');
  await Promise.resolve();
  assert.equal(count, 32);
  assert.deepEqual(observe.drops(), { observations: 68, waits: 0 });
});

const approval = { pending_approvals: [{ tool_id: secret, tool_input: { url: secret } }] };

for (const method of ['SendMessage', 'SendStreamingMessage']) {
  test(`${method} reports answer and approval separately without changing the route or v1 rows`, async t => {
    setup(t);
    const state = (id, name) => name === 'agent_status' ? (id === session ? waiting : approval) : { turns: 1 };
    async function run(observe) {
      const { calls, post } = fixture(t, observe, state);
      const responses = [await read(await post(method, send()))];
      t.mock.timers.setTime(start + 1000);
      responses.push(await read(await post(method, send())));
      await edges.settle();
      t.mock.timers.setTime(start);
      return { responses, calls, counters: edges.storeCalls.splice(0) };
    }

    const baseline = await run();
    const plain = [];
    const rows = [];
    const waits = [];
    const options = { key, controlled: true, monotonic: Date.now };
    assert.deepEqual(await run(createA2aObserver({ ...options, sink: row => plain.push(row) })), baseline);
    const observe = createA2aObserver({ ...options, sink: row => rows.push(row), waitSink: wait => waits.push(wait) });
    assert.deepEqual(await run(observe), baseline);
    const stable = ({ eventId, requestId, ...rest }) => rest;
    assert.deepEqual(rows.map(stable), plain.map(stable));
    const inputs = rows.filter(row => row.state === 'input_required');
    assert.equal(inputs.length, 2);
    assert.deepEqual(waits, [
      { v: 1, eventId: inputs[0].eventId, reason: 'answer' },
      { v: 1, eventId: inputs[1].eventId, reason: 'approval' },
    ]);
    assert.ok(!JSON.stringify({ rows, waits }).includes(secret));
  });
}

function report(observer, awaiting, state = 'TASK_STATE_INPUT_REQUIRED', skill = 'consult-on-a-site') {
  observer.onEvent({ result: { statusUpdate: { status: { state }, metadata: { skill, awaiting } } } });
}

test('only explicit consultant input waits can produce a reason', async () => {
  const rows = [];
  const waits = [];
  const observer = createA2aObserver({ key, sink: row => rows.push(row), waitSink: wait => waits.push(wait) })();
  for (const reason of [undefined, null, 'message', 'APPROVAL', secret, ['answer'], { reason: 'approval' }]) {
    report(observer, reason);
  }
  report(observer, 'answer', 'TASK_STATE_WORKING');
  report(observer, 'approval', 'TASK_STATE_COMPLETED');
  report(observer, 'answer', 'TASK_STATE_INPUT_REQUIRED', 'ask-about-site');
  report(observer, 'approval', 'input-required');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rows.length, 10);
  assert.deepEqual(waits, [{ v: 1, eventId: rows.at(-1).eventId, reason: 'approval' }]);
  assert.ok(!JSON.stringify(rows).includes(secret));
});

test('a stuck wait sink drops excess labels without displacing observations', async () => {
  const rows = [];
  const waits = [];
  const observe = createA2aObserver({
    key,
    sink: row => rows.push(row),
    waitSink: wait => {
      waits.push(wait);
      return new Promise(() => {});
    },
  });
  const observer = observe();
  for (let i = 0; i < 40; i++) {
    report(observer, 'approval');
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(rows.length, 40);
  assert.equal(waits.length, 32);
  assert.deepEqual(observe.drops(), { observations: 0, waits: 8 });
});

test('failed or dropped observations never produce orphan wait labels', async () => {
  const rows = [];
  const waits = [];
  const observer = createA2aObserver({
    key,
    sink: async row => {
      if (row.seq === 1) throw new Error(secret);
      rows.push(row);
    },
    waitSink: wait => waits.push(wait),
  })();
  for (let i = 0; i < 40; i++) report(observer, 'answer');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rows.length, 31);
  assert.deepEqual(waits.map(wait => wait.eventId), rows.map(row => row.eventId));
});
