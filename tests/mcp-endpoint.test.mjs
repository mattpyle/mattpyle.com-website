import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { refusalForBody } from '../src/lib/mcp-audit-server.mjs';

const routeSource = readFileSync(fileURLToPath(new URL('../src/pages/mcp.ts', import.meta.url)), 'utf8');

test('a JSON-RPC batch is refused', () => {
  const refusal = refusalForBody([
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'audit_site', arguments: { url: 'a.example' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'audit_site', arguments: { url: 'b.example' } } },
  ]);

  assert.ok(refusal, 'an array body must be refused');
  assert.equal(refusal.status, 400);
  assert.equal(refusal.payload.id, null);
  assert.equal(refusal.payload.error.code, -32600);
  assert.match(refusal.payload.error.message, /one request per POST/i);
});

test('a batch of one is refused too, on its shape rather than its length', () => {
  const refusal = refusalForBody([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]);
  assert.ok(refusal, 'a single-member array is still a batch');
  assert.equal(refusal.status, 400);
});

test('an empty array is refused rather than passed through as harmless', () => {
  assert.ok(refusalForBody([]));
});

test('a single request is not refused, whatever it asks for', () => {
  const bodies = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'audit_site', arguments: { url: 'example.com' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
  ];
  for (const body of bodies) {
    assert.equal(refusalForBody(body), null, JSON.stringify(body));
  }
});

test('a body that is not an object at all is left to the transport to reject', () => {
  for (const body of ['nonsense', 42, null, true]) {
    assert.equal(refusalForBody(body), null, JSON.stringify(body));
  }
});

test('the route refuses a batch before it reaches the rate limiter or the handler', () => {
  const screen = routeSource.indexOf('refusalForBody(body)');
  const limiter = routeSource.indexOf('checkRateLimit(');
  const handler = routeSource.indexOf('handler.fetch(');

  assert.ok(screen > 0, 'src/pages/mcp.ts must consult refusalForBody');
  assert.ok(limiter > 0, 'src/pages/mcp.ts must still call checkRateLimit');
  assert.ok(handler > 0, 'src/pages/mcp.ts must still hand the request to the handler');
  assert.ok(screen < limiter, 'the batch screen must run before the rate limiter');
  assert.ok(screen < handler, 'the batch screen must run before the handler');
});

test('the rate limiter runs before the handler', () => {
  assert.ok(
    routeSource.indexOf('checkRateLimit(') < routeSource.indexOf('handler.fetch('),
    'no audit may reach the handler before it has been counted',
  );
});

test('the handler is built after the refusal and the limiter, and answers both revisions', () => {
  const screen = routeSource.indexOf('refusalForBody(body)');
  const limiter = routeSource.indexOf('checkRateLimit(');
  const built = routeSource.indexOf('createMcpHandler(');
  const called = routeSource.indexOf('handler.fetch(');
  const closed = routeSource.indexOf('handler.close()');

  assert.ok(built > 0, 'src/pages/mcp.ts must build the handler with createMcpHandler');
  assert.ok(screen < limiter && limiter < built && built < called, 'refusal, then limiter, then handler');
  assert.ok(called < closed, 'the handler is closed after the response');
  const code = routeSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.ok(!code.includes('isLegacyRequest'), 'one handler serves both revisions');
  assert.ok(!code.includes('legacy:'), 'the default stateless legacy leg is left as the SDK ships it');
  assert.match(routeSource, /createMcpHandler\(\(\) => server, MCP_HANDLER_OPTIONS\)/);
  assert.match(routeSource, /handler\.fetch\(request, \{ parsedBody: body \}\)/);
});
