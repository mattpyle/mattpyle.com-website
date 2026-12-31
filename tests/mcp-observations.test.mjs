import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { register } from 'tsx/esm/api';
import { Connection, WorkflowClient, WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import { AUDIT_WORKFLOW_TYPE } from '@mattpyle/steward/agent-audit/deep-contract';
import { createMcpObserver } from '../src/lib/mcp-observations.mjs';
import { MODERN_PROTOCOL_VERSION } from '../src/lib/mcp-audit-server.mjs';
import { answerEveryCommand, installOfflineEdges } from './helpers/offline-edges.mjs';

const edges = installOfflineEdges({ env: {
  MCP_AUDIT_RATE_SECRET: 'offline-rate-secret',
  TEMPORAL_ADDRESS: 'temporal.test:7233',
  TEMPORAL_NAMESPACE: 'offline',
  TEMPORAL_API_KEY: 'offline-key',
} });
register();
const { POST, handlePost } = await import('../src/pages/mcp.ts');
mock.method(console, 'log', () => {});
mock.method(Connection, 'connect', async () => ({}));
const key = Buffer.alloc(32, 1);
export const observations = [];
const observe = createMcpObserver({ key, sink: row => observations.push(row) });
const rpc = (method, params) => ({ jsonrpc: '2.0', id: 'private-request-id', method, params });
const call = (name, args) => rpc('tools/call', { name, arguments: args });
const url = 'https://example.com/private-path';

async function send(body, observer, headers = {}, post = POST) {
  const request = new Request('https://site.test/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'User-Agent': 'private-client',
      'X-Real-IP': '203.0.113.9',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const response = observer ? await handlePost(request, observer) : await post(/** @type {any} */ ({ request }));
  return { text: await response.text(), status: response.status, headers: Object.fromEntries(response.headers) };
}

async function compare(body, headers) {
  const count = observations.length;
  const original = await send(body, undefined, headers);
  const observed = await send(body, observe, headers);
  await edges.settle();
  assert.deepEqual(observed, original);
  assert.equal(observations.length, count + 1);
  const row = observations.at(-1);
  assert.equal(row.httpStatus, original.status);
  assert.equal(row.v, 1);
  assert.equal(row.source, 'mcp');
  assert.match(row.eventId, /^e-[a-f0-9]{32}$/);
  assert.equal(new Date(row.observedAt).toISOString(), row.observedAt);
  assert.ok(Number.isInteger(row.durationMs) && row.durationMs >= 0);
  assert.doesNotMatch(JSON.stringify(row), /example\.com|private|203\.0\.113|steward-audit|offline/);
  return row;
}

test('POST returns the same bytes and headers across SSE, JSON, notifications and explicit refusals', async () => {
  const init = await compare(rpc('initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'private-client', version: '1' },
  }));
  assert.equal(init.method, 'initialize');
  assert.equal(init.hasResult, true);
  const list = await compare(rpc('tools/list'));
  assert.equal(list.tool, 'none');
  assert.equal(list.hasResult, true);
  const discovery = await compare(rpc('server/discover', {
    _meta: {
      'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL_VERSION,
      'io.modelcontextprotocol/clientCapabilities': {},
      'io.modelcontextprotocol/clientInfo': { name: 'private-client', version: '1' },
    },
  }), { 'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION, 'Mcp-Method': 'server/discover' });
  assert.equal(discovery.method, 'server/discover');
  assert.equal(discovery.hasResult, true);
  const notification = await compare({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notification.method, 'unknown');
  assert.equal(notification.hasResult, undefined);
  assert.equal((await compare('{bad-json')).rpcError, true);
  assert.equal((await compare([call('audit_site', { url })])).refused, true);
  edges.answerStore = commands => commands[0][0] === 'INCR' && commands[0][1].startsWith('mcp:')
    ? Response.json([{ result: 999 }, { result: 1 }]) : answerEveryCommand(commands);
  const limited = await compare(call('audit_site', { url }));
  assert.equal(limited.httpStatus, 429);
  assert.equal(limited.refused, true);
});

test('only confirmed work links a start, reuse and read, without extra workflow calls', async t => {
  let reused = false;
  let workflowId;
  const start = t.mock.method(WorkflowClient.prototype, 'start', async (_, options) => {
    workflowId = options.workflowId;
    if (reused) throw new WorkflowExecutionAlreadyStartedError('already running', workflowId, AUDIT_WORKFLOW_TYPE);
  });
  let done = false;
  const read = t.mock.method(WorkflowClient.prototype, 'getHandle', id => ({
    describe: async () => ({ type: id === workflowId ? AUDIT_WORKFLOW_TYPE : 'other', status: { name: done ? 'COMPLETED' : 'RUNNING' }, raw: {} }),
    query: async () => ({ url, phase: 'rendering', result: done ? { schemaVersion: 3, notes: ['private-note'] } : undefined }),
  }));
  const args = { url, idempotencyKey: 'private-key' };
  const initial = await compare(call('deep_audit', args));
  assert.equal(initial.accepted, true);
  assert.match(initial.auditRef, /^audit-[a-f0-9]{32}$/);
  reused = true;
  const reuse = await compare(call('deep_audit', args));
  assert.equal(reuse.reused, true);
  assert.equal(reuse.auditRef, initial.auditRef);
  assert.equal(start.mock.callCount(), 4);
  const pending = await compare(call('get_audit', { workflowId }));
  assert.equal(pending.done, false);
  assert.equal(pending.succeeded, undefined);
  assert.equal(pending.view, 'status');
  assert.equal(pending.auditRef, initial.auditRef);
  const missing = await compare(call('get_audit', { workflowId: 'steward-audit-private' }));
  assert.equal(missing.httpStatus, 200);
  assert.equal(missing.isError, true);
  assert.equal(missing.auditRef, undefined);
  done = true;
  const completed = await compare(call('get_audit', { workflowId }));
  assert.equal(completed.done, true);
  assert.equal(completed.succeeded, true);
  const report = await compare(call('get_audit', { workflowId, view: 'report' }));
  assert.equal(report.auditRef, initial.auditRef);
  assert.equal(report.view, 'report');
  assert.equal(report.done, undefined);
  assert.equal(read.mock.callCount(), 8);
});

test('throwing, rejected and stalled observers cannot break POST or queue unlimited writes', async () => {
  const request = rpc('tools/list');
  const plain = await send(request);
  const fail = () => { throw new Error('offline'); };
  for (const observer of [fail, createMcpObserver({ key, sink: fail }), createMcpObserver({ key, sink: async () => fail() })]) {
    assert.deepEqual(await send(request, observer), plain);
    await edges.settle();
  }
  let writes = 0;
  const stalled = createMcpObserver({ key, sink: () => { writes++; return new Promise(() => {}); } });
  for (let i = 0; i < 40; i++) await send([], stalled);
  assert.equal(writes, 32);
});

test('production POST sends only validated metadata to the protected receiver and tolerates delivery failure', async t => {
  const config = {
    VERCEL: '1', VERCEL_ENV: 'production', EBSY_MCP_ENABLED: 'true',
    EBSY_MCP_URL: 'https://ebsy-receiver.vercel.app/mcp',
    EBSY_MCP_KEY: 'ab'.repeat(32), EBSY_MCP_TOKEN: 'cd'.repeat(32),
  };
  const { configuredMcpObserver } = await import('../src/lib/mcp-admission.mjs');
  for (const invalid of [
    { VERCEL_ENV: 'preview' }, { VERCEL: '' }, { EBSY_MCP_ENABLED: '1' },
    { EBSY_MCP_URL: 'https://elsewhere.test/mcp' }, { EBSY_MCP_KEY: 'short' },
    { EBSY_MCP_TOKEN: config.EBSY_MCP_KEY }, { EBSY_A2A_TOKEN: config.EBSY_MCP_TOKEN },
  ]) assert.equal(configuredMcpObserver({ ...config, ...invalid }), undefined);

  const saved = process.env;
  let route;
  try {
    process.env = { ...saved, ...config };
    route = await import('../src/pages/mcp.ts?delivery');
  } finally {
    process.env = saved;
  }
  const calls = [];
  edges.route(config.EBSY_MCP_URL, (_, init) => {
    calls.push(init);
    throw new Error('offline');
  });
  const context = globalThis[Symbol.for('@vercel/request-context')];
  const get = context.get;
  let identity;
  t.mock.method(context, 'get', () => ({ ...get(), headers: { 'x-vercel-oidc-token': identity } }));
  const body = rpc('tools/list');
  const baseline = await send(body);
  for (const exp of [0, Math.floor(Date.now() / 1000) + 300]) {
    identity = 'e30.' + Buffer.from(JSON.stringify({ exp })).toString('base64url') + '.sig';
    assert.deepEqual(await send(body, undefined, {}, route.POST), baseline);
    await edges.settle();
    assert.equal(calls.length, exp ? 1 : 0);
  }
  const [init] = calls;
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers.Authorization, 'Bearer ' + config.EBSY_MCP_TOKEN);
  assert.equal(init.headers['x-vercel-trusted-oidc-idp-token'], identity);
  const row = JSON.parse(init.body);
  assert.equal(row.source, 'mcp');
  assert.equal(row.method, 'tools/list');
  assert.equal(row.hasResult, true);
  for (const value of [body.id, identity, config.EBSY_MCP_KEY, config.EBSY_MCP_TOKEN, '203.0.113.9']) {
    assert.equal(init.body.includes(value), false);
  }
});
