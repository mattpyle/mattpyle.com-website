import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'tsx/esm/api';
import { callerHash, DEFAULT_SESSION_PER_CALLER } from '../src/lib/mcp-rate-limit.mjs';
import { answerEveryCommand, installOfflineEdges } from './helpers/offline-edges.mjs';

const RATE_SECRET = 'offline-rate-secret';
const CALLER_IP = '203.0.113.9';

const edges = installOfflineEdges({
  env: {
    MCP_AUDIT_RATE_SECRET: RATE_SECRET,
    TEMPORAL_ADDRESS: 'temporal.test:7233',
    TEMPORAL_NAMESPACE: 'offline',
    TEMPORAL_API_KEY: 'offline-key',
  },
});

register();
const { POST } = await import('../src/pages/a2a.ts');

test('a consultant message over the session limit is charged to the session tier and refused before any session starts', async (t) => {
  t.mock.method(console, 'log', () => {});
  edges.answerStore = (commands) =>
    commands[0][0] === 'INCR' && commands[0][1].startsWith('mcp:')
      ? Response.json([{ result: DEFAULT_SESSION_PER_CALLER + 1 }, { result: 1 }])
      : answerEveryCommand(commands);

  const response = await POST(
    /** @type {any} */ ({
      request: new Request('https://site.test/a2a', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'A2A-Version': '1.0', 'X-Real-IP': CALLER_IP },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 9,
          method: 'SendMessage',
          params: {
            message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'Review my site' }], metadata: { skill: 'consult-on-a-site' } },
          },
        }),
      }),
    })
  );

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.error.code, -32000);
  assert.equal(body.error.data[0].metadata.tier, 'session');
  assert.equal(body.error.data[0].metadata.scope, 'caller');
  await edges.settle();
  const rateKeys = edges.storeCalls.flat().filter(([name, key]) => name === 'INCR' && key.startsWith('mcp:')).map(([, key]) => key);
  assert.equal(rateKeys.length, 1);
  assert.ok(rateKeys[0].startsWith(`mcp:v1:session:caller:${callerHash(CALLER_IP, RATE_SECRET)}:`), rateKeys[0]);
});
