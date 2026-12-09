import assert from 'node:assert/strict';
import test from 'node:test';
import { refusalForBody } from '../src/lib/mcp-audit-server.mjs';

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
