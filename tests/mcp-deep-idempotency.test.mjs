import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { isAuditTaskId } from '../src/lib/audit-task-id.mjs';
import {
  createAuditServer,
  DEEP_TOOL_NAME,
  IDEMPOTENCY_KEY_BINDING_DAYS,
  IDEMPOTENCY_KEY_SCHEMA,
  deepCallFrom,
} from '../src/lib/mcp-audit-server.mjs';
import { chargedDeepStart, mayLookUpOverCap, overCapDeepStart } from '../src/lib/mcp-deep-start.mjs';
import { checkRateLimit, DEEP_FREE_REUSES_PER_DAY, refundReusedStart } from '../src/lib/mcp-rate-limit.mjs';
import { keyedDeepWorkflowId, keylessDeepWorkflowId } from '../src/lib/mcp-temporal.mjs';
import { countsOf, fakeStore, fakeTemporal } from './helpers/deep-fakes.mjs';

const ENV = {
  MCP_AUDIT_RATE_SECRET: 'a-test-secret',
  UPSTASH_REDIS_REST_URL: 'https://store.example',
  UPSTASH_REDIS_REST_TOKEN: 'token',
};
const IP = '203.0.113.7';
const NOW = new Date('2026-12-10T17:00:00.000Z');
const KEY = 'consultant-key-0001';
const CALLER = 'a'.repeat(32);
const DAY = '2026-12-10';

const REUSE = { key: 'mcp:v1:deep:reuse:x:2026-12-10', ttlSeconds: 100 };

const normaliseTarget = (input) => {
  const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(input) ? input : `https://${input}`);
  return { origin: url.origin, url };
};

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
  assert.deepEqual(deepCallFrom(deepCall({ url: 'example.com', idempotencyKey: KEY })), { url: 'example.com', key: KEY });
  assert.equal(deepCallFrom(deepCall({ url: 'example.com', idempotencyKey: 'short' })), null);
  assert.deepEqual(deepCallFrom(deepCall({ url: 'example.com' })), { url: 'example.com' });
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

test('a call with no caller hash starts as it always has: a random ID and the default policies', async () => {
  const temporal = fakeTemporal();
  const start = chargedDeepStart({ verdict: { day: DAY }, start: temporal.startDeepAudit, refund: async () => {} });
  const one = await start('https://example.com', 'example.com', { href: 'https://example.com/' });
  const two = await start('https://example.com', 'example.com', { href: 'https://example.com/' });
  assert.notEqual(one.workflowId, two.workflowId);
  assert.match(one.workflowId, /^steward-audit-example\.com-deep-[0-9a-f]{8}$/);
  for (const { options } of temporal.starts) {
    assert.equal(options.workflowIdReusePolicy, undefined);
    assert.equal(options.workflowIdConflictPolicy, undefined);
  }
});

test('a keyless workflow ID is deterministic, the caller, the target and the UTC day each change it, and no key reaches it', () => {
  const base = { callerHash: CALLER, href: 'https://example.com/', day: DAY };
  const id = keylessDeepWorkflowId('https://example.com', base);
  assert.equal(keylessDeepWorkflowId('https://example.com', { ...base }), id);
  assert.ok(isAuditTaskId(id), id);
  assert.match(id, /^steward-audit-example\.com-deep-a[0-9a-f]{24}$/);
  const others = [
    { ...base, callerHash: 'b'.repeat(32) },
    { ...base, href: 'https://example.com/other' },
    { ...base, day: '2026-12-11' },
  ].map((keyless) => keylessDeepWorkflowId('https://example.com', keyless));
  const keyed = keyedDeepWorkflowId('https://example.com', { callerHash: CALLER, href: 'https://example.com/', key: DAY });
  assert.equal(new Set([id, ...others, keyed]).size, 5);
});

function keylessStart(temporal, { refunds = [], outcomes = [], day = DAY } = {}) {
  return chargedDeepStart({
    verdict: { callerHash: CALLER, day, charged: [{ key: 'mcp:v1:deep:caller:x:2026-12-10', ttlSeconds: 100 }], reuse: REUSE },
    start: temporal.startDeepAudit,
    refund: async (verdict) => {
      refunds.push(verdict.charged);
      return 'refunded';
    },
    onStart: (...outcome) => outcomes.push(outcome),
  });
}

test('a keyless repeat while the run is open returns it with reused: true, starts nothing and is refunded', async (t) => {
  const temporal = fakeTemporal();
  const refunds = [];
  const outcomes = [];
  const { client, close } = await connect(keylessStart(temporal, { refunds, outcomes }));
  t.after(close);

  const first = await client.callTool({ name: DEEP_TOOL_NAME, arguments: { url: 'example.com' } });
  assert.equal(first.structuredContent.reused, undefined);
  const second = await client.callTool({ name: DEEP_TOOL_NAME, arguments: { url: 'https://example.com' } });
  assert.equal(second.structuredContent.workflowId, first.structuredContent.workflowId);
  assert.equal(second.structuredContent.reused, true);
  assert.match(second.content[0].text, /^An audit of https:\/\/example\.com from your network already started today/);

  assert.equal(temporal.runs.get(first.structuredContent.workflowId).length, 1);
  assert.equal(refunds.length, 1);
  assert.deepEqual(outcomes, [['started-auto', 'none'], ['reused', 'refunded']]);
  for (const { options } of temporal.starts) {
    assert.equal(options.workflowIdReusePolicy, 'ALLOW_DUPLICATE_FAILED_ONLY');
    assert.equal(options.workflowIdConflictPolicy, 'FAIL');
  }
});

test('a keyless repeat after the run completed returns that run, and no completed run is replaced', async () => {
  const temporal = fakeTemporal();
  const refunds = [];
  const start = keylessStart(temporal, { refunds });
  const first = await start('https://example.com', 'example.com', { href: 'https://example.com/' });
  temporal.close(first.workflowId, 'COMPLETED');

  const again = await start('https://example.com', 'example.com', { href: 'https://example.com/' });
  assert.equal(again.workflowId, first.workflowId);
  assert.equal(again.reused, true);
  assert.equal(refunds.length, 1);
  assert.deepEqual(
    temporal.runs.get(first.workflowId).map((run) => run.status),
    ['COMPLETED'],
    'get_audit on the ID still reads the completed run',
  );
});

for (const status of ['FAILED', 'TIMED_OUT', 'TERMINATED', 'CANCELED']) {
  test(`a keyless repeat after a run that ended ${status} starts a fresh run under the same ID, charged`, async () => {
    const temporal = fakeTemporal();
    const refunds = [];
    const outcomes = [];
    const start = keylessStart(temporal, { refunds, outcomes });
    const first = await start('https://example.com', 'example.com', { href: 'https://example.com/' });
    temporal.close(first.workflowId, status);

    const fresh = await start('https://example.com', 'example.com', { href: 'https://example.com/' });
    assert.equal(fresh.workflowId, first.workflowId);
    assert.equal(fresh.reused, undefined);
    assert.equal(refunds.length, 0);
    assert.deepEqual(outcomes, [['started-auto', 'none'], ['started-auto', 'none']]);
    assert.deepEqual(temporal.runs.get(first.workflowId).map((run) => run.status), [status, 'RUNNING']);
  });
}

test('the next UTC day starts a new audit of the same site', async () => {
  const temporal = fakeTemporal();
  const today = await keylessStart(temporal)('https://example.com', 'example.com', { href: 'https://example.com/' });
  const tomorrow = await keylessStart(temporal, { day: '2026-12-11' })('https://example.com', 'example.com', {
    href: 'https://example.com/',
  });
  assert.notEqual(tomorrow.workflowId, today.workflowId);
  assert.equal(tomorrow.reused, undefined);
});

test('a keyed call behaves as on master beside a keyless run of the same site', async () => {
  const temporal = fakeTemporal();
  const keyless = await keylessStart(temporal)('https://example.com', 'example.com', { href: 'https://example.com/' });
  const keyed = await keylessStart(temporal)('https://example.com', 'example.com', { href: 'https://example.com/', key: KEY });
  assert.notEqual(keyed.workflowId, keyless.workflowId);
  assert.equal(keyed.workflowId, keyedDeepWorkflowId('https://example.com', { callerHash: CALLER, href: 'https://example.com/', key: KEY }));
  assert.equal(keyed.reused, undefined);
  assert.equal(temporal.starts[1].options.workflowIdReusePolicy, 'REJECT_DUPLICATE');
});

async function callThroughTheStore(store, temporal, { env = ENV, key = KEY } = {}) {
  const verdict = await checkRateLimit({ ip: IP, tier: 'deep', env, now: NOW, fetchImpl: store.fetchImpl });
  assert.equal(verdict.allowed, true);
  const refund = ({ charged, reuse }) => refundReusedStart({ charged, reuse, env, fetchImpl: store.fetchImpl });
  return chargedDeepStart({ verdict, start: temporal.startDeepAudit, refund })('https://example.com', 'example.com', {
    href: 'https://example.com/',
    ...(key ? { key } : {}),
  });
}

const keyedCallThroughTheStore = (store, temporal, env = ENV) => callThroughTheStore(store, temporal, { env });

for (const [label, key] of [['one key', KEY], ['no key', undefined]]) {
  test(`two concurrent calls with ${label} leave a net count of one on both counters`, async () => {
    const store = fakeStore();
    const temporal = fakeTemporal();
    const [one, two] = await Promise.all([1, 2].map(() => callThroughTheStore(store, temporal, { key })));
    assert.equal(one.workflowId, two.workflowId);
    assert.equal([one.reused, two.reused].filter(Boolean).length, 1);
    assert.deepEqual(countsOf(store), { caller: 1, global: 1, reuse: 1 });
  });
}

test('an allowed and a refused deep verdict carry the UTC day they charged', async () => {
  const store = fakeStore();
  const env = { ...ENV, MCP_DEEP_RATE_PER_CALLER: '1' };
  const allowed = await checkRateLimit({ ip: IP, tier: 'deep', env, now: NOW, fetchImpl: store.fetchImpl });
  const refused = await checkRateLimit({ ip: IP, tier: 'deep', env, now: NOW, fetchImpl: store.fetchImpl });
  assert.equal(allowed.day, DAY);
  assert.equal(refused.allowed, false);
  assert.equal(refused.day, DAY);
});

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

test('a sixth keyless repeat in a UTC day returns reused: true and keeps its charge', async () => {
  const store = fakeStore();
  const temporal = fakeTemporal();
  const env = { ...ENV, MCP_DEEP_RATE_PER_CALLER: '20', MCP_DEEP_RATE_GLOBAL_PER_DAY: '20' };
  const first = await callThroughTheStore(store, temporal, { env, key: undefined });
  let sixth;
  for (let reuse = 1; reuse <= DEEP_FREE_REUSES_PER_DAY + 1; reuse += 1) sixth = await callThroughTheStore(store, temporal, { env, key: undefined });
  assert.equal(sixth.workflowId, first.workflowId);
  assert.equal(sixth.reused, true);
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
    day: DAY,
    ...extra,
  };
}

const overCap = (temporal, verdict, args = { url: 'example.com', idempotencyKey: KEY }) =>
  overCapDeepStart({ verdict, call: deepCallFrom(deepCall(args)), normaliseTarget, find: temporal.findDeepAudit });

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
    call: { url: 'example.com', key: KEY },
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

test('a keyless repeat over the cap returns its run, and the server never calls workflow.start', async (t) => {
  const temporal = fakeTemporal();
  const first = await keylessStart(temporal)('https://example.com', 'example.com', { href: 'https://example.com/' });
  temporal.starts.length = 0;

  const outcomes = [];
  const attach = await overCapDeepStart({
    verdict: overCapVerdict(),
    call: deepCallFrom(deepCall({ url: 'example.com' })),
    normaliseTarget,
    find: temporal.findDeepAudit,
    onStart: (...outcome) => outcomes.push(outcome),
  });
  assert.equal(typeof attach, 'function');
  const { client, close } = await connect(attach);
  t.after(close);
  const result = await client.callTool({ name: DEEP_TOOL_NAME, arguments: { url: 'example.com' } });
  assert.equal(result.structuredContent.workflowId, first.workflowId);
  assert.equal(result.structuredContent.reused, true);
  assert.equal(temporal.starts.length, 0, 'no start on the over-cap path');
  assert.deepEqual(outcomes, [['reused-overcap', 'none']]);
});

test('a keyless call over the cap with no run today gets the 429', async () => {
  const temporal = fakeTemporal();
  await keylessStart(temporal, { day: '2026-12-09' })('https://example.com', 'example.com', { href: 'https://example.com/' });
  assert.equal(await overCap(temporal, overCapVerdict(), { url: 'example.com' }), null);
  assert.equal(temporal.described.length, 1);
});

test('a call over the cap with a malformed key gets the 429 with no lookup', async () => {
  const temporal = fakeTemporal();
  assert.equal(await overCap(temporal, overCapVerdict(), { url: 'example.com', idempotencyKey: 'bad key!' }), null);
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
