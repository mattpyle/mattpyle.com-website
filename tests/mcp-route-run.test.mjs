import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'tsx/esm/api';
import { counterDay, mcpKeyFor, parseHitField } from '../src/lib/agent-hits.mjs';
import { MODERN_PROTOCOL_VERSION, TOOL_NAME, GET_AUDIT_TOOL_NAME } from '../src/lib/mcp-audit-server.mjs';
import { callerHash, DEFAULT_PER_CALLER, DEFAULT_READ_PER_CALLER } from '../src/lib/mcp-rate-limit.mjs';
import { answerEveryCommand, installOfflineEdges } from './helpers/offline-edges.mjs';

const RATE_SECRET = 'offline-rate-secret';
const CALLER_IP = '203.0.113.9';
const AUDIT_ID = 'steward-audit-example.com-deep-1a2b3c4d';

const edges = installOfflineEdges({
  env: {
    MCP_AUDIT_RATE_SECRET: RATE_SECRET,
    TEMPORAL_ADDRESS: undefined,
    TEMPORAL_NAMESPACE: undefined,
    TEMPORAL_API_KEY: undefined,
  },
});

register();
const { GET, POST } = await import('../src/pages/mcp.ts');

/**
 * @param {unknown} body
 * @param {Record<string, string>} [headers]
 */
function post(body, headers = {}) {
  const request = new Request('https://site.test/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'User-Agent': 'offline-test/1.0',
      'X-Real-IP': CALLER_IP,
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return POST(/** @type {any} */ ({ request }));
}

/** @param {Response} response */
async function rpcBody(response) {
  const text = await response.text();
  if (!response.headers.get('content-type')?.includes('text/event-stream')) return JSON.parse(text);
  const data = text.split('\n').find((line) => line.startsWith('data: '));
  return JSON.parse(data.slice('data: '.length));
}

const call = (name, args) => ({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } });

/** @param {number} used */
function storeCountsCallersAt(used) {
  edges.answerStore = (commands) =>
    commands[0][0] === 'INCR' && commands[0][1].startsWith('mcp:')
      ? Response.json([{ result: used }, { result: 1 }])
      : answerEveryCommand(commands);
}

async function storeWrites() {
  await edges.settle();
  const commands = edges.storeCalls.flat();
  const census = mcpKeyFor(counterDay(new Date()));
  return {
    hits: commands
      .filter(([name]) => name === 'HINCRBY')
      .map(([, , field]) => parseHitField(field))
      .filter(Boolean)
      .map(({ event, path }) => `${event} ${path}`),
    census: commands
      .filter(([name, key, field]) => name === 'HINCRBY' && key === census && field.includes('|method|'))
      .map(([, , field]) => field.split('|').at(-1)),
    rateKeys: commands.filter(([name, key]) => name === 'INCR' && key.startsWith('mcp:')).map(([, key]) => key),
  };
}

/** @param {import('node:test').TestContext} t */
function quietLog(t) {
  t.mock.method(console, 'log', () => {});
}

test('tools/list is answered by the MCP handler and counted once in each counter', async (t) => {
  quietLog(t);
  const response = await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' });

  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control'), /\bno-store\b/);
  const body = await rpcBody(response);
  assert.deepEqual(body.result.tools.map((tool) => tool.name), [TOOL_NAME]);
  assert.deepEqual(await storeWrites(), { hits: ['surface /mcp'], census: ['tools/list'], rateKeys: [] });
});

test('initialize is answered for the modern revision and for an older one', async (t) => {
  quietLog(t);
  for (const protocolVersion of [MODERN_PROTOCOL_VERSION, '2025-06-18']) {
    const response = await post({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion, capabilities: {}, clientInfo: { name: 'offline-test', version: '1.0' } },
    });
    assert.equal(response.status, 200, protocolVersion);
    const body = await rpcBody(response);
    assert.equal(body.error, undefined, protocolVersion);
    assert.equal(body.result.serverInfo.name, 'steward-audit', protocolVersion);
  }
});

test('an audit over the per-caller limit is refused with 429, Retry-After and the tier in data', async (t) => {
  quietLog(t);
  storeCountsCallersAt(DEFAULT_PER_CALLER + 1);

  const response = await post(call(TOOL_NAME, { url: 'example.com' }));

  assert.equal(response.status, 429);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  const body = await response.json();
  assert.equal(body.id, 7);
  assert.equal(body.error.code, -32000);
  assert.match(body.error.message, /^Rate limited: this caller has used 10 audits in the current window\. Try again in \d+ seconds\.$/);
  assert.equal(body.error.data.tier, 'fast');
  assert.equal(body.error.data.scope, 'caller');
  assert.equal(body.error.data.limit, DEFAULT_PER_CALLER);
  const retryAfter = body.error.data.retryAfterSeconds;
  assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 3600, String(retryAfter));
  assert.equal(response.headers.get('retry-after'), String(retryAfter));

  const { rateKeys } = await storeWrites();
  assert.equal(rateKeys.length, 1, 'the caller is refused before the global count');
  assert.ok(rateKeys[0].startsWith(`mcp:v1:caller:${callerHash(CALLER_IP, RATE_SECRET)}:`), rateKeys[0]);
});

test('a read over its limit is refused in the same 429 shape, under the read tier', async (t) => {
  quietLog(t);
  storeCountsCallersAt(DEFAULT_READ_PER_CALLER + 1);

  const response = await post(call(GET_AUDIT_TOOL_NAME, { workflowId: AUDIT_ID }));

  assert.equal(response.status, 429);
  const body = await response.json();
  assert.equal(body.error.data.tier, 'read');
  assert.equal(response.headers.get('retry-after'), String(body.error.data.retryAfterSeconds));
  assert.ok((await storeWrites()).rateKeys[0].startsWith('mcp:v1:read:caller:'));
});

test('a read under its limit passes the limiter and is answered by the handler', async (t) => {
  quietLog(t);
  storeCountsCallersAt(1);

  const response = await post(call(GET_AUDIT_TOOL_NAME, { workflowId: AUDIT_ID }));

  assert.equal(response.status, 200);
  const body = await rpcBody(response);
  assert.notEqual(body.error?.code, -32000);
  assert.equal((await storeWrites()).rateKeys.length, 1);
});

test('a batch is refused with 400 before the limiter, and is still counted', async (t) => {
  quietLog(t);
  const response = await post([call(TOOL_NAME, { url: 'a.example' }), call(TOOL_NAME, { url: 'b.example' })]);

  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, -32600);
  const writes = await storeWrites();
  assert.deepEqual(writes.rateKeys, []);
  assert.equal(writes.hits.length, 1);
  assert.equal(writes.census.length, 1);
});

test('a body that is not JSON gets a parse error, and is still counted', async (t) => {
  quietLog(t);
  const response = await post('{not json');

  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, -32700);
  const writes = await storeWrites();
  assert.deepEqual(writes.hits, ['surface /mcp']);
  assert.equal(writes.census.length, 1);
});

test('a rate-limited call is counted once in each counter', async (t) => {
  quietLog(t);
  storeCountsCallersAt(DEFAULT_PER_CALLER + 1);

  assert.equal((await post(call(TOOL_NAME, { url: 'example.com' }))).status, 429);
  const writes = await storeWrites();
  assert.deepEqual(writes.hits, ['surface /mcp']);
  assert.deepEqual(writes.census, ['tools/call']);
});

test('a counter store that never answers or rejects does not delay or fail the response', async (t) => {
  quietLog(t);
  const stores = {
    'never answers': () => new Promise(() => {}),
    rejects: () => Promise.reject(new Error('store down')),
  };
  for (const [name, answer] of Object.entries(stores)) {
    edges.answerStore = answer;
    const response = await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal(response.status, 200, name);
    assert.equal((await rpcBody(response)).result.tools[0].name, TOOL_NAME, name);
  }
});

test('every kind of /mcp answer carries the one Cache-Control value no-store', async (t) => {
  quietLog(t);
  const modernMeta = {
    'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL_VERSION,
    'io.modelcontextprotocol/clientCapabilities': {},
    'io.modelcontextprotocol/clientInfo': { name: 'offline-test', version: '1.0' },
  };
  const kinds = {
    'GET, 405': () => GET(/** @type {any} */ ({ request: new Request('https://site.test/mcp') })),
    'body not JSON, 400': () => post('{not json'),
    'batch, 400': () => post([call(TOOL_NAME, { url: 'a.example' }), call(TOOL_NAME, { url: 'b.example' })]),
    'rate limited, 429': () => {
      storeCountsCallersAt(DEFAULT_PER_CALLER + 1);
      return post(call(TOOL_NAME, { url: 'example.com' }));
    },
    'older revision, event stream': () => post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    'older revision notification, 202': () => post({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    'modern revision, JSON': () =>
      post(
        { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: modernMeta } },
        { 'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION, 'Mcp-Method': 'tools/list' },
      ),
  };
  const seen = {};
  for (const [kind, send] of Object.entries(kinds)) {
    edges.answerStore = answerEveryCommand;
    const response = await send();
    seen[kind] = `${response.status} ${response.headers.get('content-type')?.split(';')[0]}`;
    assert.equal(response.headers.get('cache-control'), 'no-store', kind);
    await response.text();
    await edges.settle();
  }
  assert.deepEqual(seen, {
    'GET, 405': '405 application/json',
    'body not JSON, 400': '400 application/json',
    'batch, 400': '400 application/json',
    'rate limited, 429': '429 application/json',
    'older revision, event stream': '200 text/event-stream',
    'older revision notification, 202': '202 text/plain',
    'modern revision, JSON': '200 application/json',
  });
});
