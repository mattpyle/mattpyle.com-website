import assert from 'node:assert/strict';
import test from 'node:test';
import { configuredHttpObserver } from '../src/lib/http-admission.mjs';
import { NEGOTIATED_FETCH_HEADER } from '../src/lib/markdown-negotiation.mjs';
import { installOfflineEdges } from './helpers/offline-edges.mjs';

const start = 1800000000000;
const week = 7 * 86400000;
const token = 'test-'.repeat(8);
const env = {
  VERCEL: '1', VERCEL_ENV: 'production', EBSY_HTTP_ENABLED: 'true',
  EBSY_HTTP_START: String(start), EBSY_HTTP_TOKEN: token,
};
const edges = installOfflineEdges({ env });
const origin = 'https://site.test';
const receiver = 'https://ebsy-receiver.vercel.app/http';
export const rows = [];

test('require explicit production settings and a distinct submission token', () => {
  for (const change of [
    { VERCEL: '' }, { VERCEL_ENV: 'preview' }, { EBSY_HTTP_ENABLED: '1' },
    { EBSY_HTTP_TOKEN: 'short' }, { EBSY_HTTP_START: 'bad' }, { EBSY_HTTP_START: undefined },
    { EBSY_MCP_TOKEN: token }, { EBSY_A2A_KEY: token },
  ]) assert.equal(configuredHttpObserver({ ...env, ...change }), undefined);
});

test('middleware sends eligible decisions only during the pilot and leaves counters alone', async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.timers.enable({ apis: ['Date'], now: start - 1 });
  const { default: middleware, handleRequest } = await import('../middleware.ts');
  const context = globalThis[Symbol.for('@vercel/request-context')];
  const original = context.get;
  const jwt = 'a.' + Buffer.from(JSON.stringify({ exp: (start + week) / 1000 + 60 })).toString('base64url') + '.b';
  const requests = [];
  edges.route(receiver, (_, init) => {
    requests.push(init);
    rows.push(JSON.parse(init.body));
    return new Response(null, { status: 503 });
  });
  edges.route(origin + '/about.md', () => new Response('# PRIVATE'));
  edges.route(origin + '/audit.md', () => new Response(null, { status: 404 }));
  async function visit(path, headers = {}, method = 'GET') {
    const request = new Request(origin + path, { headers, method });
    const plain = await handleRequest(request);
    await edges.settle();
    const counters = edges.storeCalls.splice(0);
    const actual = await middleware(request);
    await edges.settle();
    assert.deepEqual(edges.storeCalls.splice(0), counters);
    assert.deepEqual([...actual.headers], [...plain.headers]);
    assert.equal(actual.status, plain.status);
    assert.equal(await actual.text(), await plain.text());
  }
  await visit('/llms.txt', { 'x-vercel-oidc-token': jwt });
  t.mock.method(context, 'get', () => ({ ...original(), headers: { 'x-vercel-oidc-token': jwt } }));
  await visit('/llms.txt');
  t.mock.timers.tick(1);
  const bot = { 'user-agent': 'GPTBot/1.2 PRIVATE' };
  await visit('/robots.txt', bot);
  await visit('/sitemap-0.xml', bot);
  await visit('/about/', { 'user-agent': 'Mozilla/5.0' });
  await visit('/about/', { 'signature-agent': 'invalid' });
  await visit('/agents.md', { 'user-agent': 'Argus Site Inspector' });
  await visit('/about.md', { [NEGOTIATED_FETCH_HEADER]: '1' });
  await visit('/llms.txt', bot, 'POST');
  assert.equal(rows.length, 0);
  await visit('/llms.txt?PRIVATE', {}, 'HEAD');
  await visit('/about.md');
  await visit('/about/', bot);
  await visit('/about/', { accept: 'text/markdown' });
  await visit('/audit/', { accept: 'text/markdown' });
  await configuredHttpObserver(env)(new Request(origin + '/about/', { headers: { 'signature-agent': 'PRIVATE' } }),
    performance.now(), null, new Response(), Promise.resolve({ verification: 'signed' }));
  t.mock.timers.tick(week);
  await visit('/llms.txt');
  assert.deepEqual(rows.map(r => [r.route, r.client, r.decision, r.siblingStatus]), [
    ['llms', 'unknown', 'pass', null], ['direct_markdown', 'unknown', 'pass', null],
    ['page', 'claimed_agent', 'pass', null], ['page', 'unknown', 'markdown', 200],
    ['page', 'unknown', 'pass', 404], ['page', 'verified_agent', 'pass', null],
  ]);
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE|GPTBot|site\.test/);
  for (const init of requests) {
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.Authorization, 'Bearer ' + token);
    assert.equal(init.headers['x-vercel-trusted-oidc-idp-token'], jwt);
  }
});
