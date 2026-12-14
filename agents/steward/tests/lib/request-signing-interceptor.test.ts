import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signRequestsTo } from '../../src/lib/request-signing-interceptor.js';
import { generateSigningKey, signerFromJwk } from '../../src/lib/agent-audit/request-signing.js';
import type { CdpConnection } from '../../src/lib/cdp-connection.js';

function fakeConnection(): {
  connection: CdpConnection;
  sent: Array<{ method: string; params: any; sessionId?: string }>;
  emit: (message: unknown) => void;
} {
  const sent: Array<{ method: string; params: any; sessionId?: string }> = [];
  const listeners = new Set<(message: any) => void>();
  const connection: CdpConnection = {
    async send(method, params = {}, sessionId) {
      sent.push({ method, params, sessionId });
      if (method === 'Target.attachToTarget') return { sessionId: `s-${params.targetId}` };
      if (method === 'Target.getTargets') return { targetInfos: [{ type: 'page', targetId: 'one' }, { type: 'service_worker', targetId: 'sw' }] };
      return {};
    },
    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {},
  };
  return { connection, sent, emit: (message) => listeners.forEach((listener) => listener(message)) };
}

const origin = 'https://www.example.test';
const signer = signerFromJwk(generateSigningKey().privateJwk);
const paused = (sessionId: string, requestId: string, url: string) => ({
  method: 'Fetch.requestPaused',
  sessionId,
  params: { requestId, request: { url, method: 'GET', headers: { 'User-Agent': 'x', signature: 'stale' } } },
});

test('each paused request to the origin gets its own signature, a stale one dropped', async () => {
  const { connection, sent, emit } = fakeConnection();
  const interceptor = signRequestsTo(connection, { origin, signer });
  await interceptor.attach('s1');
  emit(paused('s1', 'a', `${origin}/`));
  emit(paused('s1', 'b', `${origin}/`));

  const continued = sent.filter((call) => call.method === 'Fetch.continueRequest');
  assert.equal(continued.length, 2);
  const signatures = continued.map((call) => call.params.headers.filter((h: { name: string }) => h.name === 'signature'));
  for (const found of signatures) assert.equal(found.length, 1);
  assert.notEqual(signatures[0][0].value, signatures[1][0].value);
  assert.notEqual(signatures[0][0].value, 'stale');
  const enable = sent.find((call) => call.method === 'Fetch.enable');
  assert.deepEqual(enable?.params.patterns, [{ urlPattern: `${origin}/*`, requestStage: 'Request' }]);
});

test('a request to another origin is continued unsigned, and another session is ignored', async () => {
  const { connection, sent, emit } = fakeConnection();
  const interceptor = signRequestsTo(connection, { origin, signer });
  await interceptor.attach('s1');
  emit(paused('s1', 'a', 'https://elsewhere.test/x.js'));
  emit(paused('other', 'b', `${origin}/`));

  const continued = sent.filter((call) => call.method === 'Fetch.continueRequest');
  assert.equal(continued.length, 1);
  const names = continued[0].params.headers.map((h: { name: string }) => h.name);
  assert.equal(names.includes('signature-input'), false);
});

test('watching new pages attaches to each page target once and to no other kind', async () => {
  const { connection, sent, emit } = fakeConnection();
  const interceptor = signRequestsTo(connection, { origin, signer });
  await interceptor.watchNewPages();
  emit({ method: 'Target.targetCreated', params: { targetInfo: { type: 'page', targetId: 'one' } } });
  emit({ method: 'Target.targetCreated', params: { targetInfo: { type: 'page', targetId: 'two' } } });
  emit({ method: 'Target.targetCreated', params: { targetInfo: { type: 'worker', targetId: 'w' } } });
  await new Promise((resolve) => setImmediate(resolve));

  const attached = sent.filter((call) => call.method === 'Target.attachToTarget').map((call) => call.params.targetId);
  assert.deepEqual(attached, ['one', 'two']);
  interceptor.stop();
});
