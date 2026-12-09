import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'tsx/esm/api';
import { a2aKeyFor, counterDay, parseHitField } from '../src/lib/agent-hits.mjs';
import { SSE_HEADERS } from '../src/lib/a2a-sse.mjs';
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
const { GET, POST } = await import('../src/pages/a2a.ts');

/** @param {unknown} body */
function post(body) {
  const request = new Request('https://site.test/a2a', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'A2A-Version': '1.0',
      'User-Agent': 'offline-test/1.0',
      'X-Real-IP': CALLER_IP,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return POST(/** @type {any} */ ({ request }));
}

/**
 * @param {string} method
 * @param {string} text
 * @param {string} skill
 */
const message = (method, text, skill) => ({
  jsonrpc: '2.0',
  id: 7,
  method,
  params: { message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text }], metadata: { skill } } },
});

const ask = (method = 'SendMessage') => message(method, 'What is llms.txt?', 'ask-about-site');
const audit = () => message('SendMessage', 'audit https://example.com', 'audit-a-site');
const getTask = () => ({ jsonrpc: '2.0', id: 8, method: 'GetTask', params: { id: AUDIT_ID } });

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
  const census = a2aKeyFor(counterDay(new Date()));
  const field = (kind) =>
    commands
      .filter(([name, key, value]) => name === 'HINCRBY' && key === census && value.split('|')[1] === kind)
      .map(([, , value]) => value.split('|')[2]);
  return {
    hits: commands
      .filter(([name]) => name === 'HINCRBY')
      .map(([, , value]) => parseHitField(value))
      .filter(Boolean)
      .map(({ event, path }) => `${event} ${path}`),
    census: { method: field('method'), skill: field('skill'), tier: field('tier') },
    rateKeys: commands.filter(([name, key]) => name === 'INCR' && key.startsWith('mcp:')).map(([, key]) => key),
  };
}

/** @param {import('node:test').TestContext} t */
function captureLog(t) {
  return t.mock.method(console, 'log', () => {}).mock;
}

test('an ask message is answered, and counted once as a hit and once in the census under its skill', async (t) => {
  captureLog(t);
  const response = await post(ask());

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.json();
  assert.equal(body.id, 7);
  assert.equal(body.result.message.role, 'ROLE_AGENT');
  assert.ok(body.result.message.parts[0].text.length > 0);
  assert.deepEqual(await storeWrites(), {
    hits: ['surface /a2a'],
    census: { method: ['SendMessage'], skill: ['ask-about-site'], tier: ['none'] },
    rateKeys: [],
  });
});

test('an audit over the per-caller limit is refused in a JSON-RPC error, under the shared caller key', async (t) => {
  captureLog(t);
  storeCountsCallersAt(DEFAULT_PER_CALLER + 1);

  const response = await post(audit());

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  const body = await response.json();
  assert.equal(body.id, 7);
  assert.equal(body.error.code, -32000);
  assert.match(body.error.message, /^Rate limited: this caller has used 10 audits in the current window\. Try again in \d+ seconds\./);
  assert.match(body.error.message, /shared with the MCP endpoint/);
  const [info] = body.error.data;
  assert.equal(info['@type'], 'type.googleapis.com/google.rpc.ErrorInfo');
  assert.equal(info.reason, 'RATE_LIMITED');
  assert.equal(info.metadata.tier, 'fast');
  assert.equal(info.metadata.scope, 'caller');
  assert.equal(info.metadata.limit, String(DEFAULT_PER_CALLER));
  assert.match(body.error.message, new RegExp(`Try again in ${info.metadata.retryAfterSeconds} seconds\\.`));
  const writes = await storeWrites();
  assert.equal(writes.rateKeys.length, 1);
  assert.ok(writes.rateKeys[0].startsWith(`mcp:v1:caller:${callerHash(CALLER_IP, RATE_SECRET)}:`), writes.rateKeys[0]);
  assert.deepEqual(writes.hits, ['surface /a2a']);
  assert.deepEqual(writes.census, { method: ['SendMessage'], skill: ['audit-a-site'], tier: ['fast'] });
});

test('GetTask over the read limit is refused under the read tier and the shared caller key', async (t) => {
  captureLog(t);
  storeCountsCallersAt(DEFAULT_READ_PER_CALLER + 1);

  const response = await post(getTask());

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.error.code, -32000);
  assert.match(body.error.message, /^Rate limited: this caller is reading too fast\./);
  assert.equal(body.error.data[0].metadata.tier, 'read');
  const { rateKeys } = await storeWrites();
  assert.equal(rateKeys.length, 1);
  assert.ok(rateKeys[0].startsWith(`mcp:v1:read:caller:${callerHash(CALLER_IP, RATE_SECRET)}:`), rateKeys[0]);
});

test('a streaming ask is answered as an event stream with the shared headers, and logs its end', async (t) => {
  const log = captureLog(t);
  const response = await post(ask('SendStreamingMessage'));

  assert.equal(response.status, 200);
  for (const [name, value] of Object.entries(SSE_HEADERS)) assert.equal(response.headers.get(name), value, name);
  const text = await response.text();
  const data = text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));
  assert.ok(data.length >= 1);
  assert.equal(data[0].result.message.role, 'ROLE_AGENT');
  const ends = log.calls.map((call) => String(call.arguments[0])).filter((line) => line.startsWith('[a2a]') && line.includes(' events='));
  assert.equal(ends.length, 1, 'one log line when the stream ends');
  assert.match(ends[0], /outcome="stream\//);
});

test('a body that is not JSON is answered with a parse error and counted as unparsed', async (t) => {
  captureLog(t);
  const response = await post('{not json');

  const body = await response.json();
  assert.equal(body.error.code, -32700);
  const writes = await storeWrites();
  assert.deepEqual(writes.hits, ['surface /a2a']);
  assert.deepEqual(writes.census.method, ['unparsed']);
});

test('a GET is answered with 405 and is not counted', async (t) => {
  captureLog(t);
  const response = await GET(/** @type {any} */ ({ request: new Request('https://site.test/a2a') }));

  assert.equal(response.status, 405);
  await edges.settle();
  assert.deepEqual(edges.storeCalls, []);
});

test('a counter store that never answers or rejects does not delay or fail the reply', async (t) => {
  captureLog(t);
  const stores = {
    'never answers': () => new Promise(() => {}),
    rejects: () => Promise.reject(new Error('store down')),
  };
  for (const [name, answer] of Object.entries(stores)) {
    edges.answerStore = answer;
    const response = await post(ask());
    assert.equal(response.status, 200, name);
    assert.equal((await response.json()).result.message.role, 'ROLE_AGENT', name);
  }
});
