import test from 'node:test';
import assert from 'node:assert/strict';
import { webMcpEndpoint } from '../src/lib/webmcp-report-endpoint.mjs';
import { installOfflineEdges } from './helpers/offline-edges.mjs';

const edges = installOfflineEdges();
const url = 'https://www.mattpyle.com/webmcp/report.json';
const env = {
  VERCEL: '1', VERCEL_ENV: 'production', EBSY_WEBMCP_ENABLED: 'true',
  PUBLIC_WEBMCP_START: String(Date.now() - 5000), EBSY_WEBMCP_TOKEN: 'test-'.repeat(8), EBSY_WEBMCP_KEY: 'a'.repeat(64),
};
const row = {
  v: 2, source: 'webmcp', eventId: 'e-' + '1'.repeat(32), documentRef: 'doc-' + '2'.repeat(32),
  observedAt: new Date().toISOString(), durationMs: 5, tool: 'search_content', outcome: 'empty', resultBucket: '0',
};
function request(rows = [row], headers = {}, target = url) {
  return new Request(target, {
    method: 'POST', body: JSON.stringify(rows),
    headers: { origin: new URL(url).origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', ...headers },
  });
}

test('WebMCP disables reporting outside the production window and refuses reused secrets', async () => {
  for (const change of [
    { VERCEL_ENV: 'preview' }, { EBSY_WEBMCP_ENABLED: undefined }, { PUBLIC_WEBMCP_START: 'bad' },
    { PUBLIC_WEBMCP_START: String(Date.now() + 60000) }, { PUBLIC_WEBMCP_START: String(Date.now() - 604800000) },
    { EBSY_HTTP_TOKEN: env.EBSY_WEBMCP_TOKEN }, { EBSY_WEBMCP_KEY: env.EBSY_WEBMCP_TOKEN },
  ]) assert.equal((await webMcpEndpoint({ ...env, ...change })(request())).status, 404);
});

test('reject the whole batch on bad origin, size, shape, tool, timestamp or private data', async () => {
  const receive = webMcpEndpoint(env);
  for (const [headers, code] of [
    [{ origin: 'https://other.test' }, 403], [{ 'sec-fetch-site': 'cross-site' }, 403],
    [{ 'content-type': 'text/plain' }, 415], [{ 'content-length': '3000' }, 413],
  ]) assert.equal((await receive(request([row], headers))).status, code);
  assert.equal((await receive(request([row], {}, url + '?q=private'))).status, 403);
  for (const invalid of [
    [], [row, row], [row, row, row, row, row], ['x'.repeat(2100)], [{ ...row, tool: 'set_appearance' }],
    [{ ...row, tool: 'sign_guestbook' }], [{ ...row, observedAt: new Date(0).toISOString() }],
    [{ ...row, resultBucket: '6+' }], [{ ...row, outcome: 'exception' }], [{ ...row, durationMs: -1 }],
    [row, { ...row, eventId: 'e-' + '4'.repeat(32), query: 'private' }],
    [row, { ...row, eventId: 'e-' + '4'.repeat(32), documentRef: 'doc-' + '4'.repeat(32) }],
  ]) assert.equal((await receive(request(invalid))).status, 400);
  assert.equal(edges.kept.length, 0);
});

test('limit attempts locally even when a caller sends invalid fields', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const receive = webMcpEndpoint(env);
  for (let i = 0; i < 30; i++) assert.equal((await receive(request([]))).status, 400);
  assert.equal((await receive(request())).status, 429);
});

export const forwarded = [];
test('forward only validated rows with server aliases through the protected channel', async t => {
  const context = globalThis[Symbol.for('@vercel/request-context')];
  const original = context.get;
  const jwt = 'a.' + Buffer.from(JSON.stringify({ exp: Math.ceil(Date.now() / 1000) + 60 })).toString('base64url') + '.b';
  t.mock.method(context, 'get', () => ({ ...original(), headers: { 'x-vercel-oidc-token': jwt } }));
  const sends = [];
  edges.route('https://ebsy-receiver.vercel.app/webmcp', (_, init) => {
    sends.push(init);
    forwarded.push(JSON.parse(init.body));
    return new Response(null, { status: 503 });
  });
  const batch = [row, { ...row, eventId: 'e-' + '3'.repeat(32), tool: 'describe_site', resultBucket: null, outcome: 'success' }];
  const response = await webMcpEndpoint(env)(request(batch));
  await edges.settle();
  assert.equal(response.status, 202);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(await response.text(), '');
  assert.equal(sends.length, 2);
  assert.equal(forwarded[0].documentRef, forwarded[1].documentRef);
  assert.notEqual(forwarded[0].documentRef, row.documentRef);
  assert.notEqual(forwarded[0].eventId, row.eventId);
  assert.notEqual(forwarded[0].eventId, forwarded[1].eventId);
  for (const init of sends) {
    assert.equal(init.headers.Authorization, 'Bearer ' + env.EBSY_WEBMCP_TOKEN);
    assert.equal(init.headers['x-vercel-trusted-oidc-idp-token'], jwt);
    assert.equal(init.redirect, 'error');
  }
});
