import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError } from '@temporalio/client';
import { AUDIT_WORKFLOW_TYPE } from '@mattpyle/steward/agent-audit/deep-contract';
import { isAuditTaskId } from '../src/lib/audit-task-id.mjs';
import {
  createAuditServer,
  DEEP_TOOL_NAME,
  IDEMPOTENCY_KEY_BINDING_DAYS,
  IDEMPOTENCY_KEY_SCHEMA,
  keyedDeepCallFrom,
} from '../src/lib/mcp-audit-server.mjs';
import { chargedDeepStart, mayLookUpOverCap, overCapDeepStart } from '../src/lib/mcp-deep-start.mjs';
import { checkRateLimit, DEEP_FREE_REUSES_PER_DAY, refundReusedStart } from '../src/lib/mcp-rate-limit.mjs';
import { createDeepStartersForTests, keyedDeepWorkflowId } from '../src/lib/mcp-temporal.mjs';

const ENV = {
  MCP_AUDIT_RATE_SECRET: 'a-test-secret',
  UPSTASH_REDIS_REST_URL: 'https://store.example',
  UPSTASH_REDIS_REST_TOKEN: 'token',
};
const IP = '203.0.113.7';
const NOW = new Date('2026-12-10T17:00:00.000Z');
const KEY = 'consultant-key-0001';
const CALLER = 'a'.repeat(32);

const REUSE = { key: 'mcp:v1:deep:reuse:x:2026-12-10', ttlSeconds: 100 };

const normaliseTarget = (input) => {
  const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(input) ? input : `https://${input}`);
  return { origin: url.origin, url };
};

function fakeTemporal() {
  const runs = new Map();
  const starts = [];
  const described = [];
  const client = {
    workflow: {
      async start(type, options) {
        starts.push({ type, options });
        if (runs.has(options.workflowId)) {
          throw new WorkflowExecutionAlreadyStartedError('Workflow execution already started', options.workflowId, type);
        }
        runs.set(options.workflowId, type);
        return {};
      },
      getHandle(workflowId) {
        return {
          async describe() {
            described.push(workflowId);
            if (!runs.has(workflowId)) throw new WorkflowNotFoundError('not found', workflowId, undefined);
            return { type: runs.get(workflowId) };
          },
        };
      },
    },
  };
  return { ...createDeepStartersForTests(async () => client), runs, starts, described };
}

function fakeStore() {
  const counts = new Map();
  const fetchImpl = async (_url, init) => {
    const replies = JSON.parse(init.body).map(([command, key]) => {
      if (command === 'INCR') counts.set(key, (counts.get(key) ?? 0) + 1);
      if (command === 'DECR') counts.set(key, (counts.get(key) ?? 0) - 1);
      return { result: command === 'EXPIRE' ? 1 : counts.get(key) };
    });
    return { ok: true, status: 200, json: async () => replies };
  };
  return { counts, fetchImpl };
}

async function connect(startAudit) {
  const server = createAuditServer({
    runAudit: async () => ({}),
    renderSummary: () => '',
    normaliseTarget,
    version: '9.9.9',
    userAgent: 'test-audit/9.9.9',
    deep: { startAudit, readView: async () => '{}\n' },
  });
  const client = new Client({ name: 'test', version: '0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return { client, close: () => Promise.all([client.close(), server.close()]) };
}

const deepCall = (args) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: DEEP_TOOL_NAME, arguments: args } });

test('a keyed workflow ID is deterministic, and the caller, the target and the key each change it', () => {
  const base = { callerHash: CALLER, href: 'https://example.com/', key: KEY };
  const id = keyedDeepWorkflowId('https://example.com', base);
  assert.equal(keyedDeepWorkflowId('https://example.com', { ...base }), id);
  assert.ok(isAuditTaskId(id), id);
  assert.match(id, /^steward-audit-example\.com-deep-k[0-9a-f]{24}$/);
  const others = [
    { ...base, callerHash: 'b'.repeat(32) },
    { ...base, href: 'https://example.com/other' },
    { ...base, key: 'consultant-key-0002' },
  ].map((keyed) => keyedDeepWorkflowId('https://example.com', keyed));
  assert.equal(new Set([id, ...others]).size, 4);
});

test('the idempotency key is 8 to 128 characters of letters, digits and . _ : -', () => {
  for (const good of ['a'.repeat(8), 'a'.repeat(128), 'run:1.a_b-C']) assert.ok(IDEMPOTENCY_KEY_SCHEMA.safeParse(good).success, good);
  for (const bad of ['a'.repeat(7), 'a'.repeat(129), 'has space1', 'slash/1234', '']) {
    assert.ok(!IDEMPOTENCY_KEY_SCHEMA.safeParse(bad).success, bad);
  }
  assert.deepEqual(keyedDeepCallFrom(deepCall({ url: 'example.com', idempotencyKey: KEY })), { url: 'example.com', key: KEY });
  assert.equal(keyedDeepCallFrom(deepCall({ url: 'example.com', idempotencyKey: 'short' })), null);
  assert.equal(keyedDeepCallFrom(deepCall({ url: 'example.com' })), null);
});

test('the tool refuses a malformed key and starts nothing', async (t) => {
  const temporal = fakeTemporal();
  const { client, close } = await connect(chargedDeepStart({ verdict: { callerHash: CALLER }, start: temporal.startDeepAudit, refund: async () => {} }));
  t.after(close);
  const result = await client.callTool({ name: DEEP_TOOL_NAME, arguments: { url: 'example.com', idempotencyKey: 'bad key!' } });
  assert.equal(result.isError, true);
  assert.equal(temporal.starts.length, 0);
});

test('a repeat with one key returns the first audit with reused: true, and only the repeat is refunded', async (t) => {
  const temporal = fakeTemporal();
  const refunds = [];
  const charged = [{ key: 'mcp:v1:deep:caller:x:2026-12-10', ttlSeconds: 100 }];
  const refund = async (verdict) => {
    refunds.push(verdict.charged);
    return 'refunded';
  };
  const start = chargedDeepStart({ verdict: { callerHash: CALLER, charged, reuse: REUSE }, start: temporal.startDeepAudit, refund });
  const { client, close } = await connect(start);
  t.after(close);

  const first = await client.callTool({ name: DEEP_TOOL_NAME, arguments: { url: 'example.com', idempotencyKey: KEY } });
  assert.equal(first.structuredContent.reused, undefined);
  assert.equal(refunds.length, 0, 'a first start is not refunded');

  const second = await client.callTool({ name: DEEP_TOOL_NAME, arguments: { url: 'https://example.com', idempotencyKey: KEY } });
  assert.equal(second.structuredContent.workflowId, first.structuredContent.workflowId);
  assert.equal(second.structuredContent.reused, true);
  assert.match(second.content[0].text, /already started/);
  assert.deepEqual(refunds, [charged], 'the repeat is refunded once');

  assert.equal(temporal.starts.length, 2);
  for (const { options } of temporal.starts) {
    assert.equal(options.workflowIdReusePolicy, 'REJECT_DUPLICATE');
    assert.equal(options.workflowIdConflictPolicy, 'FAIL');
  }
});

test('the same key for a different target starts a new audit and is charged', async (t) => {
  const temporal = fakeTemporal();
  const refunds = [];
  const start = chargedDeepStart({ verdict: { callerHash: CALLER, charged: [], reuse: REUSE }, start: temporal.startDeepAudit, refund: async (verdict) => refunds.push(verdict) });
  const { client, close } = await connect(start);
  t.after(close);

  const one = await client.callTool({ name: DEEP_TOOL_NAME, arguments: { url: 'example.com', idempotencyKey: KEY } });
  const two = await client.callTool({ name: DEEP_TOOL_NAME, arguments: { url: 'example.com/pricing', idempotencyKey: KEY } });
  assert.notEqual(two.structuredContent.workflowId, one.structuredContent.workflowId);
  assert.equal(two.structuredContent.reused, undefined);
  assert.equal(temporal.runs.size, 2);
  assert.equal(refunds.length, 0);
});

test('a keyless call starts as it always has: a random ID and the default policies', async () => {
  const temporal = fakeTemporal();
  const start = chargedDeepStart({ verdict: { callerHash: CALLER }, start: temporal.startDeepAudit, refund: async () => {} });
  const one = await start('https://example.com', 'example.com');
  const two = await start('https://example.com', 'example.com');
  assert.notEqual(one.workflowId, two.workflowId);
  assert.match(one.workflowId, /^steward-audit-example\.com-deep-[0-9a-f]{8}$/);
  for (const { options } of temporal.starts) {
    assert.equal(options.workflowIdReusePolicy, undefined);
    assert.equal(options.workflowIdConflictPolicy, undefined);
  }
});

test('two calls with one key leave a net count of one on both counters', async () => {
  const store = fakeStore();
  const temporal = fakeTemporal();
  const call = async () => {
    const verdict = await checkRateLimit({ ip: IP, tier: 'deep', env: ENV, now: NOW, fetchImpl: store.fetchImpl });
    assert.equal(verdict.allowed, true);
    const refund = ({ charged, reuse }) => refundReusedStart({ charged, reuse, env: ENV, fetchImpl: store.fetchImpl });
    return chargedDeepStart({ verdict, start: temporal.startDeepAudit, refund })('https://example.com', 'example.com', {
      key: KEY,
      href: 'https://example.com/',
    });
  };
  const [one, two] = await Promise.all([call(), call()]);
  assert.equal(one.workflowId, two.workflowId);
  assert.equal([one.reused, two.reused].filter(Boolean).length, 1);
  assert.deepEqual(countsOf(store), { caller: 1, global: 1, reuse: 1 });
});

function countsOf(store) {
  const named = (part) => [...store.counts].find(([key]) => key.includes(part))?.[1] ?? 0;
  return { caller: named(':deep:caller:'), global: named(':deep:global:'), reuse: named(':deep:reuse:') };
}

async function keyedCallThroughTheStore(store, temporal, env = ENV) {
  const verdict = await checkRateLimit({ ip: IP, tier: 'deep', env, now: NOW, fetchImpl: store.fetchImpl });
  assert.equal(verdict.allowed, true);
  const refund = ({ charged, reuse }) => refundReusedStart({ charged, reuse, env, fetchImpl: store.fetchImpl });
  return chargedDeepStart({ verdict, start: temporal.startDeepAudit, refund })('https://example.com', 'example.com', {
    key: KEY,
    href: 'https://example.com/',
  });
}

test('the fifth reuse in a UTC day is refunded', async () => {
  const store = fakeStore();
  const temporal = fakeTemporal();
  const env = { ...ENV, MCP_DEEP_RATE_PER_CALLER: '20', MCP_DEEP_RATE_GLOBAL_PER_DAY: '20' };
  await keyedCallThroughTheStore(store, temporal, env);
  for (let reuse = 1; reuse <= DEEP_FREE_REUSES_PER_DAY; reuse += 1) {
    assert.equal((await keyedCallThroughTheStore(store, temporal, env)).reused, true);
  }
  assert.deepEqual(countsOf(store), { caller: 1, global: 1, reuse: 5 });
});

test('the sixth reuse in a UTC day is not refunded', async () => {
  const store = fakeStore();
  const temporal = fakeTemporal();
  const env = { ...ENV, MCP_DEEP_RATE_PER_CALLER: '20', MCP_DEEP_RATE_GLOBAL_PER_DAY: '20' };
  await keyedCallThroughTheStore(store, temporal, env);
  for (let reuse = 1; reuse <= DEEP_FREE_REUSES_PER_DAY + 1; reuse += 1) await keyedCallThroughTheStore(store, temporal, env);
  assert.deepEqual(countsOf(store), { caller: 2, global: 2, reuse: 6 });
});

test('a refund that fails still returns the reused audit, and says so to the log', async () => {
  const temporal = fakeTemporal();
  const outcomes = [];
  const start = chargedDeepStart({
    verdict: { callerHash: CALLER, charged: [{ key: 'k', ttlSeconds: 1 }], reuse: REUSE },
    start: temporal.startDeepAudit,
    refund: async () => {
      throw new Error('store down');
    },
    onStart: (...outcome) => outcomes.push(outcome),
  });
  const keyed = { key: KEY, href: 'https://example.com/' };
  await start('https://example.com', 'example.com', keyed);
  const again = await start('https://example.com', 'example.com', keyed);
  assert.equal(again.reused, true);
  assert.deepEqual(outcomes, [['started-keyed', 'none'], ['reused', 'failed']]);
});

function overCapVerdict(extra = {}) {
  return {
    allowed: false,
    scope: 'caller',
    caller: { used: 3, limit: 2 },
    callerHash: CALLER,
    ...extra,
  };
}

const overCap = (temporal, verdict, args = { url: 'example.com', idempotencyKey: KEY }) =>
  overCapDeepStart({ verdict, body: deepCall(args), normaliseTarget, find: temporal.findDeepAudit });

test('a keyed call over the cap gets the existing audit, and the server never calls workflow.start', async (t) => {
  const temporal = fakeTemporal();
  const first = await chargedDeepStart({ verdict: { callerHash: CALLER }, start: temporal.startDeepAudit, refund: async () => {} })(
    'https://example.com',
    'example.com',
    { key: KEY, href: 'https://example.com/' },
  );
  temporal.starts.length = 0;

  const attach = await overCap(temporal, overCapVerdict());
  assert.equal(typeof attach, 'function');
  const { client, close } = await connect(attach);
  t.after(close);
  const result = await client.callTool({ name: DEEP_TOOL_NAME, arguments: { url: 'example.com', idempotencyKey: KEY } });
  assert.equal(result.structuredContent.workflowId, first.workflowId);
  assert.equal(result.structuredContent.reused, true);
  assert.equal(temporal.starts.length, 0, 'no start on the over-cap path');
});

test('an over-cap attach leaves the caller count risen', async () => {
  const store = fakeStore();
  const temporal = fakeTemporal();
  const env = { ...ENV, MCP_DEEP_RATE_PER_CALLER: '1' };
  await keyedCallThroughTheStore(store, temporal, env);
  const refused = await checkRateLimit({ ip: IP, tier: 'deep', env, now: NOW, fetchImpl: store.fetchImpl });
  assert.equal(refused.scope, 'caller');
  const refund = ({ charged, reuse }) => refundReusedStart({ charged, reuse, env, fetchImpl: store.fetchImpl });
  const attach = await overCapDeepStart({
    verdict: { ...refused, charged: [{ key: [...store.counts.keys()][0], ttlSeconds: 100 }], reuse: REUSE },
    body: deepCall({ url: 'example.com', idempotencyKey: KEY }),
    normaliseTarget,
    find: temporal.findDeepAudit,
    refund,
  });
  assert.equal((await attach()).reused, true);
  assert.deepEqual(countsOf(store), { caller: 2, global: 1, reuse: 0 });
});

test('a keyed call over the cap with no existing audit gets the 429', async () => {
  const temporal = fakeTemporal();
  assert.equal(await overCap(temporal, overCapVerdict()), null);
  assert.equal(temporal.described.length, 1);
  assert.equal(temporal.starts.length, 0);
});

test('a refusal by the global cap looks up the existing audit too', async () => {
  const temporal = fakeTemporal();
  await temporal.startDeepAudit('https://example.com', 'example.com', { callerHash: CALLER, href: 'https://example.com/', key: KEY });
  const attach = await overCap(temporal, overCapVerdict({ scope: 'global', caller: { used: 1, limit: 2 } }));
  assert.equal(typeof attach, 'function');
});

test('a keyless call over the cap gets the 429 with no lookup', async () => {
  const temporal = fakeTemporal();
  assert.equal(await overCap(temporal, overCapVerdict(), { url: 'example.com' }), null);
  assert.equal(temporal.described.length, 0);
});

test('a caller more than two over its cap gets the 429 with no lookup', async () => {
  const temporal = fakeTemporal();
  assert.ok(mayLookUpOverCap(overCapVerdict({ caller: { used: 4, limit: 2 } })));
  assert.equal(await overCap(temporal, overCapVerdict({ caller: { used: 5, limit: 2 } })), null);
  assert.equal(temporal.described.length, 0);
});

for (const scope of ['store', 'config', 'caller-unknown']) {
  test(`a refusal with scope ${scope} gets the 429 with no lookup`, async () => {
    const temporal = fakeTemporal();
    const verdict = await checkRateLimit({
      ip: scope === 'caller-unknown' ? null : IP,
      tier: 'deep',
      env: scope === 'config' ? { ...ENV, MCP_AUDIT_RATE_SECRET: '' } : scope === 'store' ? { MCP_AUDIT_RATE_SECRET: 'x' } : ENV,
      now: NOW,
      fetchImpl: fakeStore().fetchImpl,
    });
    assert.equal(verdict.scope, scope);
    assert.equal(await overCap(temporal, verdict), null);
    assert.equal(temporal.described.length, 0);
  });
}

test('a refused verdict carries the caller count and what it charged, for either scope', async () => {
  const store = fakeStore();
  const env = { ...ENV, MCP_DEEP_RATE_PER_CALLER: '1', MCP_DEEP_RATE_GLOBAL_PER_DAY: '1' };
  const check = (ip) => checkRateLimit({ ip, tier: 'deep', env, now: NOW, fetchImpl: store.fetchImpl });
  await check(IP);
  const byCaller = await check(IP);
  assert.equal(byCaller.scope, 'caller');
  assert.deepEqual(byCaller.caller, { used: 2, limit: 1 });
  const byGlobal = await check('198.51.100.9');
  assert.equal(byGlobal.scope, 'global');
  assert.deepEqual(byGlobal.caller, { used: 1, limit: 1 });
  assert.equal(typeof byGlobal.callerHash, 'string');
});

test('public/agents.md names the same number of days a key stays bound as the tool does', () => {
  const agents = readFileSync(new URL('../public/agents.md', import.meta.url), 'utf8');
  const named = [...agents.matchAll(/key stays bound to its audit for (\d+) days/g)].map((match) => Number(match[1]));
  assert.deepEqual(named, [IDEMPOTENCY_KEY_BINDING_DAYS]);
});
