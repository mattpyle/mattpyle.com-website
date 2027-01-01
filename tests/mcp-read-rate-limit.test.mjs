import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import {
  checkRateLimit,
  DEFAULT_READ_PER_CALLER,
  DEFAULT_READ_WINDOW_SECONDS,
  readCallerKeyFor,
  readReadLimits,
} from '../src/lib/mcp-rate-limit.mjs';
import {
  createAuditServer,
  DEEP_TOOL_NAME,
  GET_AUDIT_OUTPUT_SHAPE,
  GET_AUDIT_TOOL_NAME,
  STATUS_POLL_SECONDS,
  tierFor,
  TOOL_NAME,
} from '../src/lib/mcp-audit-server.mjs';
import { A2A_METHOD, respond } from '../src/lib/a2a-responder.mjs';
import { consultantTaskIdFor, consultantTurnTaskId } from '../src/lib/consultant-task-id.mjs';

const IP = '203.0.113.7';
const HASH = '5689b2211a4a900895af69e079f77c7e';
const SECRET = 'a-test-secret';
const NOW = new Date('2026-08-15T15:20:30.000Z');
const NEXT_MINUTE = new Date('2026-08-15T15:21:00.000Z');
const READ_KEY = `mcp:v1:read:caller:${HASH}:29780120`;

const ENV = {
  MCP_AUDIT_RATE_SECRET: SECRET,
  UPSTASH_REDIS_REST_URL: 'https://store.example',
  UPSTASH_REDIS_REST_TOKEN: 'token',
};

function fakeStore({ fail = false } = {}) {
  const calls = [];
  const state = {};
  const fetchImpl = async (url, init) => {
    const commands = JSON.parse(init.body);
    calls.push({ url, commands });
    if (fail) return { ok: false, status: 500, json: async () => [] };
    const key = commands[0][1];
    state[key] = (state[key] ?? 0) + 1;
    return { ok: true, status: 200, json: async () => [{ result: state[key] }, { result: 1 }] };
  };
  return { fetchImpl, calls, state };
}

const check = (store, input = {}) =>
  checkRateLimit({ ip: IP, tier: 'read', env: ENV, now: NOW, fetchImpl: store.fetchImpl, ...input });

const read = (path) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

test('the read limits come from the environment, with documented defaults', () => {
  assert.equal(DEFAULT_READ_PER_CALLER, 60);
  assert.equal(DEFAULT_READ_WINDOW_SECONDS, 60);
  assert.deepEqual(readReadLimits({}), { perCaller: 60, windowSeconds: 60 });
  assert.deepEqual(
    readReadLimits({ MCP_READ_RATE_PER_CALLER: '120', MCP_READ_RATE_WINDOW_SECONDS: '30' }),
    { perCaller: 120, windowSeconds: 30 }
  );
});

test('a malformed read limit falls back to its default rather than throwing', () => {
  for (const bad of ['', 'sixty', '0', '-1', 'NaN']) {
    assert.deepEqual(
      readReadLimits({ MCP_READ_RATE_PER_CALLER: bad, MCP_READ_RATE_WINDOW_SECONDS: bad }),
      { perCaller: 60, windowSeconds: 60 },
      bad
    );
  }
});

test('an allowed read is one store request, on the read key, expiring with its window', async () => {
  const store = fakeStore();
  const verdict = await check(store);

  assert.deepEqual(verdict, { allowed: true, tier: 'read', caller: { used: 1, limit: 60 } });
  assert.deepEqual(store.calls, [
    {
      url: 'https://store.example/pipeline',
      commands: [
        ['INCR', READ_KEY],
        ['EXPIRE', READ_KEY, '30'],
      ],
    },
  ]);
  assert.equal(readCallerKeyFor(HASH, 29780120), READ_KEY);
  assert.equal(READ_KEY.includes(IP), false);
});

test('the TTL is never longer than the window', async () => {
  for (const [at, ttl] of [
    ['2026-08-15T15:20:00.000Z', '60'],
    ['2026-08-15T15:20:59.000Z', '1'],
  ]) {
    const store = fakeStore();
    await check(store, { now: new Date(at) });
    assert.equal(store.calls[0].commands[1][2], ttl, at);
  }
});

test('the 61st read in a window is refused, and the next window allows again', async () => {
  const store = fakeStore();
  for (let i = 1; i <= 60; i += 1) {
    const verdict = await check(store);
    assert.equal(verdict.allowed, true, `read ${i}`);
  }

  const refused = await check(store);
  assert.deepEqual(refused, {
    allowed: false,
    tier: 'read',
    scope: 'caller',
    reason: 'this caller is reading too fast',
    retryAfterSeconds: 30,
    used: 61,
    limit: 60,
    caller: { used: 61, limit: 60 },
    callerHash: HASH,
  });
  assert.equal(store.calls.length, 61);

  const later = await check(store, { now: NEXT_MINUTE });
  assert.deepEqual(later, { allowed: true, tier: 'read', caller: { used: 1, limit: 60 } });
});

test('the read tier has no global key, and a refused read touches no other tier', async () => {
  const store = fakeStore();
  for (let i = 0; i < 65; i += 1) await check(store);

  assert.deepEqual(Object.keys(store.state), [READ_KEY]);
  assert.equal(store.calls.every((call) => call.commands[0][1] === READ_KEY), true);
});

test('the 11th cancel in a minute is refused, whatever the caller has read, and a store error allows one', async () => {
  const store = fakeStore();
  for (let i = 1; i <= 61; i += 1) await check(store);
  for (let i = 1; i <= 10; i += 1) assert.equal((await check(store, { tier: 'cancel' })).allowed, true, `cancel ${i}`);

  const refused = await check(store, { tier: 'cancel' });
  assert.deepEqual(
    [refused.allowed, refused.reason, refused.limit, refused.retryAfterSeconds],
    [false, 'this caller is canceling too fast', 10, 30]
  );
  assert.equal(store.state[`mcp:v1:cancel:caller:${HASH}:29780120`], 11);
  assert.equal((await check(fakeStore({ fail: true }), { tier: 'cancel' })).allowed, true);
});

test('another caller reads freely while one caller is refused', async () => {
  const store = fakeStore();
  for (let i = 0; i < 61; i += 1) await check(store);
  assert.equal((await check(store)).allowed, false);

  const other = await check(store, { ip: '198.51.100.9' });
  assert.deepEqual(other, { allowed: true, tier: 'read', caller: { used: 1, limit: 60 } });
});

test('reads do not spend the fast tier, and audits do not spend reads', async () => {
  const store = fakeStore();
  for (let i = 0; i < 61; i += 1) await check(store);

  const fast = await check(store, { tier: 'fast' });
  assert.equal(fast.allowed, true);
  assert.deepEqual(fast.caller, { used: 1, limit: 10 });
  assert.deepEqual(fast.global, { used: 1, limit: 500 });

  assert.equal(store.state[READ_KEY], 61);
});

test('a store error allows a read and refuses a fast audit', async () => {
  const store = fakeStore({ fail: true });

  const reading = await check(store);
  assert.deepEqual(reading, {
    allowed: true,
    tier: 'read',
    counted: false,
    scope: 'store',
    reason: 'the rate-limit store could not be reached: Error',
  });

  for (const tier of ['fast', 'deep', 'session']) {
    const verdict = await check(store, { tier });
    assert.equal(verdict.allowed, false, tier);
    assert.equal(verdict.scope, 'store', tier);
  }
});

test('a store that throws, and a store that answers nonsense, also allow a read', async () => {
  const throwing = { fetchImpl: async () => { throw new TypeError('fetch failed'); } };
  assert.equal((await check(throwing)).allowed, true);
  assert.equal((await check(throwing)).counted, false);

  const nonsense = { fetchImpl: async () => ({ ok: true, status: 200, json: async () => [{ result: 'many' }] }) };
  assert.equal((await check(nonsense)).allowed, true);
  assert.equal((await check(nonsense, { tier: 'fast' })).allowed, false);
});

test('a missing secret, store or address allows a read, and still refuses an audit', async () => {
  const cases = [
    ['config', { env: { ...ENV, MCP_AUDIT_RATE_SECRET: undefined } }],
    ['store', { env: { MCP_AUDIT_RATE_SECRET: SECRET } }],
    ['caller-unknown', { ip: null }],
  ];
  for (const [scope, input] of cases) {
    const store = fakeStore();
    const reading = await check(store, input);
    assert.equal(reading.allowed, true, scope);
    assert.equal(reading.counted, false, scope);
    assert.equal(reading.scope, scope);

    const audit = await check(store, { ...input, tier: 'fast' });
    assert.equal(audit.allowed, false, scope);
    assert.equal(audit.scope, scope);
    assert.equal(store.calls.length, 0, 'neither reached the store');
  }
});

test('a read still counts, and is still refused, when the store works', async () => {
  const store = { fetchImpl: async () => ({ ok: true, status: 200, json: async () => [{ result: 61 }, { result: 1 }] }) };
  const verdict = await check(store);
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.scope, 'caller');
});

test('a slow store holds a read for about half a second, then the read goes ahead', async () => {
  const hanging = {
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason));
      }),
  };
  const started = Date.now();
  const verdict = await check(hanging);
  const waited = Date.now() - started;

  assert.equal(verdict.allowed, true);
  assert.equal(verdict.counted, false);
  assert.ok(waited >= 400, `waited ${waited} ms`);
  assert.ok(waited < 1400, `waited ${waited} ms, which is the other tiers' timeout`);
});

const AUDIT_ID = 'steward-audit-example.com-deep-1a2b3c4d';
const call = (name, args) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });

test('tierFor maps each method to the budget it spends', () => {
  for (const method of ['initialize', 'tools/list', 'ping', 'notifications/initialized', 'server/discover']) {
    assert.equal(tierFor({ jsonrpc: '2.0', id: 1, method }), null, method);
  }
  assert.equal(tierFor(call(TOOL_NAME, { url: 'example.com' })), 'fast');
  assert.equal(tierFor(call(DEEP_TOOL_NAME, { url: 'example.com' })), 'deep');
  assert.equal(tierFor(call('no_such_tool', {})), 'fast');
  for (const body of [null, undefined, 'tools/call', 7]) assert.equal(tierFor(body), null);
});

test('get_audit is counted as a read on every view', () => {
  assert.equal(tierFor(call(GET_AUDIT_TOOL_NAME, { workflowId: AUDIT_ID })), 'read');
  for (const view of ['status', 'report', 'summary']) {
    assert.equal(tierFor(call(GET_AUDIT_TOOL_NAME, { workflowId: AUDIT_ID, view })), 'read', view);
  }
});

test('get_audit with an id that is not an audit id reaches no Temporal call, and is not counted', () => {
  for (const args of [{}, { workflowId: '' }, { workflowId: 'wf-1' }, { workflowId: 7 }, { workflowId: `${AUDIT_ID}/..` }]) {
    assert.equal(tierFor(call(GET_AUDIT_TOOL_NAME, args)), null, JSON.stringify(args));
  }
  assert.equal(tierFor({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: GET_AUDIT_TOOL_NAME } }), null);
});

function connect(readView) {
  const server = createAuditServer({
    runAudit: async () => ({}),
    renderSummary: () => '# Audit',
    normaliseTarget: (input) => ({ origin: `https://${input}`, url: new URL(`https://${input}`) }),
    version: '9.9.9',
    userAgent: 'test-audit/9.9.9',
    deep: { startAudit: async () => ({ workflowId: AUDIT_ID }), readView },
  });
  const client = new Client({ name: 'test', version: '0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  return Promise.all([client.connect(clientTransport), server.connect(serverTransport)]).then(() => ({
    client,
    close: () => Promise.all([client.close(), server.close()]),
  }));
}

const document = (fields) => `${JSON.stringify(fields, null, 2)}\n`;
const RUNNING = { workflowId: AUDIT_ID, url: 'example.com', tier: 'deep', execution: 'RUNNING', done: false, succeeded: false, queued: false };
const FINISHED = { ...RUNNING, execution: 'COMPLETED', done: true, succeeded: true };

test('the status of a running audit says how long to wait before the next read', async (t) => {
  const { client, close } = await connect(async () => document(RUNNING));
  t.after(close);

  const result = await client.callTool({ name: GET_AUDIT_TOOL_NAME, arguments: { workflowId: AUDIT_ID } });
  assert.equal(STATUS_POLL_SECONDS, 5);
  assert.equal(result.structuredContent.pollAfterSeconds, 5);
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  assert.deepEqual(result.structuredContent, { ...RUNNING, pollAfterSeconds: 5 });
  assert.equal(GET_AUDIT_OUTPUT_SHAPE.safeParse(result.structuredContent).success, true);
});

test('a finished audit, and the other two views, carry no polling hint', async (t) => {
  const { client, close } = await connect(async (_id, view) =>
    view === 'status' ? document(FINISHED) : view === 'report' ? document({ done: false, checks: [] }) : '# Audit\n'
  );
  t.after(close);

  const status = await client.callTool({ name: GET_AUDIT_TOOL_NAME, arguments: { workflowId: AUDIT_ID } });
  assert.deepEqual(status.structuredContent, FINISHED);
  assert.equal(status.content[0].text, document(FINISHED));

  const report = await client.callTool({ name: GET_AUDIT_TOOL_NAME, arguments: { workflowId: AUDIT_ID, view: 'report' } });
  assert.equal('pollAfterSeconds' in report.structuredContent, false);
  const summary = await client.callTool({ name: GET_AUDIT_TOOL_NAME, arguments: { workflowId: AUDIT_ID, view: 'summary' } });
  assert.deepEqual(summary.structuredContent, { view: 'summary', markdown: '# Audit\n' });
});

test('the get_audit description names the interval', async (t) => {
  const { client, close } = await connect(async () => document(RUNNING));
  t.after(close);
  const { tools } = await client.listTools();
  const tool = tools.find((entry) => entry.name === GET_AUDIT_TOOL_NAME);
  assert.ok(
    tool.description.includes(`waiting "pollAfterSeconds" (${STATUS_POLL_SECONDS} seconds) between reads`),
    tool.description
  );
  assert.ok(tool.outputSchema.properties.pollAfterSeconds, 'and the schema declares the field');
});

const SESSION_ID = consultantTaskIdFor('0f8fad5b-d9cb-469f-a165-70867728950e');
const TURN_ID = consultantTurnTaskId(SESSION_ID, 1);

const REFUSED = {
  allowed: false,
  tier: 'read',
  scope: 'caller',
  reason: 'this caller is reading too fast',
  retryAfterSeconds: 23,
  used: 61,
  limit: 60,
};

function a2a({ verdict = { allowed: true, tier: 'read' }, refuses = ['read', 'cancel'], audit = true, consultant = true, checkPace = true, answered = true } = {}) {
  const asked = [];
  const reached = [];
  const reading = {
    execution: 'RUNNING',
    status: { current_turn: 1, turn_active: !answered, pending_turns: [], pending_callbacks: [], pending_approvals: [], close_reason: null },
    session: { turns: 1, ended: null, lastReply: answered ? { turn: 1, text: 'The answer.' } : null, replies: answered ? [{ turn: 1, text: 'The answer.' }] : [] },
  };
  const context = {
    digest: {},
    newId: () => 'id',
    now: () => NOW.toISOString(),
    ...(checkPace ? { checkPace: async (tier) => (asked.push(tier), refuses.includes(tier) ? verdict : { allowed: true, tier }) } : {}),
    ...(audit
      ? {
          audit: {
            checkLimit: async (tier) => (asked.push(tier), { allowed: true, tier }),
            readTask: async (id) => (reached.push(['readTask', id]), { status: { ...RUNNING, phase: 'rendering', note: 'working' } }),
            renderSummary: () => 'summary',
          },
        }
      : {}),
    ...(consultant
      ? {
          consultant: {
            checkLimit: async () => (asked.push('session'), { allowed: true }),
            engine: {
              read: async (id) => (reached.push(['read', id]), reading),
              cancel: async (id) => reached.push(['cancel', id]),
            },
          },
        }
      : {}),
  };
  const send = (method, params) => respond(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), context);
  return { asked, reached, send };
}

test('GetTask on an audit and on a consultant session are each counted as one read', async () => {
  for (const [method, id, engineCall] of [
    ['GetTask', AUDIT_ID, 'readTask'],
    ['tasks/get', AUDIT_ID, 'readTask'],
    ['GetTask', TURN_ID, 'read'],
    ['GetTask', SESSION_ID, 'read'],
    ['tasks/get', TURN_ID, 'read'],
  ]) {
    const { asked, reached, send } = a2a();
    const result = await send(method, { id });
    assert.deepEqual(asked, ['read'], `${method} ${id}`);
    assert.equal(reached[0][0], engineCall, `${method} ${id}`);
    assert.equal(result.payload.error, undefined, `${method} ${id}`);
  }
});

test('a refused read is answered in the ErrorInfo shape, and reaches no engine', async () => {
  for (const [method, id] of [
    ['GetTask', AUDIT_ID],
    ['GetTask', TURN_ID],
    ['tasks/get', AUDIT_ID],
  ]) {
    const { reached, send } = a2a({ verdict: REFUSED });
    const result = await send(method, { id });

    assert.equal(result.status, 200, 'a JSON-RPC error rides a 200 on this endpoint');
    assert.match(result.outcome, /rate-limited\/read\/caller$/);
    assert.deepEqual(result.payload, {
      jsonrpc: '2.0',
      id: 1,
      error: {
        code: -32000,
        message: 'Rate limited: this caller is reading too fast. Try again in 23 seconds.',
        data: [
          {
            '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
            reason: 'RATE_LIMITED',
            domain: result.payload.error.data[0].domain,
            metadata: { tier: 'read', scope: 'caller', retryAfterSeconds: '23', limit: '60' },
          },
        ],
      },
    });
    assert.deepEqual(reached, [], `${method} ${id}`);
  }
});

test('a caller over the read limit can still cancel, and a caller who cancels too fast is refused before any Temporal call', async () => {
  for (const method of ['CancelTask', 'tasks/cancel']) {
    const reader = a2a({ verdict: REFUSED, refuses: ['read'], answered: false });
    const canceled = await reader.send(method, { id: TURN_ID });
    assert.deepEqual(reader.asked, ['cancel'], method);
    assert.deepEqual(reader.reached, [['read', SESSION_ID], ['cancel', SESSION_ID]], method);
    assert.match(canceled.outcome, /ok\/consultant-cancel$/, method);

    const canceler = a2a({ verdict: REFUSED, refuses: ['cancel'], answered: false });
    const refused = await canceler.send(method, { id: TURN_ID });
    assert.deepEqual(canceler.reached, [], method);
    assert.match(refused.outcome, /rate-limited\/cancel\/caller$/, method);
    assert.equal(refused.payload.error.code, -32000, method);
    assert.equal(refused.payload.error.data[0].metadata.tier, 'cancel', method);
  }
});

test('a cancel that makes no Temporal call is not counted', async () => {
  for (const [id, options] of [[AUDIT_ID, {}], ['not-a-task', {}], [TURN_ID, { consultant: false }]]) {
    const { asked, reached, send } = a2a({ verdict: REFUSED, ...options });
    const result = await send('CancelTask', { id });
    assert.deepEqual(asked, [], id);
    assert.deepEqual(reached, [], id);
    assert.ok(result.payload.error, id);
  }
});

test('a follow-up message is counted as one read, and a refused one reaches no session', async () => {
  for (const method of ['SendMessage', 'SendStreamingMessage']) {
    for (const ids of [{ taskId: TURN_ID }, { contextId: SESSION_ID }]) {
      const { asked, reached, send } = a2a({ verdict: REFUSED });
      const result = await send(method, { message: { parts: [{ text: 'And then?' }], ...ids } });
      const label = JSON.stringify([method, ids]);
      assert.deepEqual(asked, ['read'], label);
      assert.deepEqual(reached, [], label);
      assert.match(result.outcome, /rate-limited\/read\/caller$/, label);
      assert.equal(result.payload.error.data[0].metadata.tier, 'read', label);
    }
  }
});

test('a GetTask that makes no Temporal call is not counted', async () => {
  const cases = [
    [{}, {}],
    [{ id: '' }, {}],
    [{ id: 'not-a-task' }, {}],
    [{ id: 'a2a-consultant-nope' }, {}],
    [{ id: AUDIT_ID }, { audit: false }],
    [{ id: TURN_ID }, { consultant: false }],
  ];
  for (const [params, options] of cases) {
    const { asked, reached, send } = a2a({ verdict: REFUSED, ...options });
    const result = await send('GetTask', params);
    const label = JSON.stringify([params, options]);
    assert.deepEqual(asked, [], label);
    assert.deepEqual(reached, [], label);
    assert.ok(result.payload.error, label);
    assert.notEqual(result.payload.error.code, -32000, label);
  }
});

test('a message to a skill that reads no session is not counted as a read', async () => {
  const digest = JSON.parse(read('../src/data/a2a-digest.json'));
  const asked = [];
  const context = {
    digest,
    newId: () => 'id',
    now: () => NOW.toISOString(),
    checkPace: async (tier) => (asked.push(tier), REFUSED),
  };
  const result = await respond(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: A2A_METHOD,
      params: { message: { contextId: 'any', parts: [{ text: 'what is this site?' }] }, metadata: { skill: 'ask-about-site' } },
    }),
    context
  );
  assert.deepEqual(asked, []);
  assert.equal(result.payload.error, undefined);
});

test('a responder given no read limiter counts nothing, and still answers', async () => {
  const { asked, reached, send } = a2a({ checkPace: false });
  const result = await send('GetTask', { id: AUDIT_ID });
  assert.deepEqual(asked, []);
  assert.deepEqual(reached, [['readTask', AUDIT_ID]]);
  assert.equal(result.payload.error, undefined);
});

test('the consultant skill waits for a reply without asking the read limiter', () => {
  const skill = read('../src/lib/a2a-consultant-skill.mjs');
  assert.doesNotMatch(skill, /checkPace/);
});
