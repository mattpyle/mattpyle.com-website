import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';
import { register } from 'tsx/esm/api';
import { SIGNATURE_AGENT_URL, generateSigningKey, signerFromJwk } from '../agents/steward/src/lib/agent-audit/request-signing.ts';
import signingKeys from '../src/data/steward-signing-keys.json' with { type: 'json' };
import { STEWARD_USER_AGENT } from '../src/lib/steward-identity.mjs';
import { DEFAULT_OWN_SESSION_PER_CALLER, DEFAULT_SESSION_PER_CALLER } from '../src/lib/mcp-rate-limit.mjs';
import { answerEveryCommand, installOfflineEdges } from './helpers/offline-edges.mjs';

const edges = installOfflineEdges({
  env: {
    EBSY_A2A_ENABLED: undefined,
    MCP_AUDIT_RATE_SECRET: 'test-only-rate-secret',
    TEMPORAL_ADDRESS: 'temporal.test:7233',
    TEMPORAL_NAMESPACE: 'offline',
    TEMPORAL_API_KEY: 'offline-key',
  },
});

register();
const { handlePost } = await import('../src/pages/a2a.ts');
const { consultantEngine } = await import('../src/lib/a2a-consultant-temporal.mjs');

const SESSION = 'a2a-consultant-aaaaaaaa-1111-2222-3333-444444444444';
const A2A = 'https://www.mattpyle.com/a2a';
const steward = generateSigningKey();
const stranger = generateSigningKey();
signingKeys.keys.push(steward.publicJwk);

mock.method(consultantEngine, 'start', async () => ({ workflowId: SESSION }));
mock.method(consultantEngine, 'read', async () => {
  const reply = { turn: 1, text: 'An answer.' };
  return {
    execution: 'RUNNING',
    status: { turn_active: false, pending_turns: [], pending_callbacks: [] },
    session: { turns: 1, replies: [reply], lastReply: reply },
  };
});
const logged = mock.method(console, 'log', () => {});

beforeEach(() => {
  edges.route(SIGNATURE_AGENT_URL, () => new Response('not found', { status: 404 }));
  logged.mock.resetCalls();
});

const signed = (privateJwk, { url = A2A, method = 'POST', now } = {}) => signerFromJwk(privateJwk).headersFor(new URL(url), method, now);

async function ask(headers, method = 'SendMessage') {
  const response = await handlePost(
    new Request(A2A, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'a2a-version': '1.0', 'x-real-ip': '203.0.113.9', 'user-agent': STEWARD_USER_AGENT, ...headers },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method,
        params: { message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'Review my site' }], metadata: { skill: 'consult-on-a-site' } } },
      }),
    })
  );
  const text = await response.text();
  const charged = edges.storeCalls.flat().filter(([command, key]) => command === 'INCR' && key.startsWith('mcp:'));
  return { text, charged: charged.map(([, key]) => key.split(':').slice(2, 4).join(':')) };
}

const lastLine = () => String(logged.mock.calls.at(-1)?.arguments[0]);

for (const method of ['SendMessage', 'SendStreamingMessage']) {
  test(`${method}: a session Steward signed for spends its own allowance and none of the visitors'`, async () => {
    const { text, charged } = await ask(signed(steward.privateJwk), method);
    assert.match(text, /TASK_STATE_COMPLETED/);
    assert.deepEqual(charged, ['own-session:caller', 'own-session:global']);
    assert.match(lastLine(), / allowance="own"/);
  });
}

const HOUR_AGO = new Date(Date.now() - 3_600_000);
const NOT_STEWARDS = {
  "no signature, with Steward's user agent": {},
  "another key's signature that names Steward": signed(stranger.privateJwk),
  'a signature Steward made for another site': signed(steward.privateJwk, { url: 'https://example.com/a2a' }),
  'a signature Steward made for another page': signed(steward.privateJwk, { url: 'https://www.mattpyle.com/mcp' }),
  'an expired signature': signed(steward.privateJwk, { now: HOUR_AGO }),
};

for (const [name, headers] of Object.entries(NOT_STEWARDS)) {
  test(`${name} spends the visitors' allowance`, async () => {
    const { charged } = await ask(headers);
    assert.deepEqual(charged, ['session:caller', 'session:global']);
    assert.doesNotMatch(lastLine(), /allowance=/);
  });
}

test("Steward's own allowance has its own end, and a visitor's is still the smaller one", async () => {
  const callerHasUsed = (used) => (commands) =>
    commands[0][0] === 'INCR' && commands[0][1].startsWith('mcp:')
      ? Response.json([{ result: used }, { result: 1 }])
      : answerEveryCommand(commands);

  edges.answerStore = callerHasUsed(DEFAULT_SESSION_PER_CALLER + 1);
  assert.match((await ask({})).text, /Rate limited/);
  assert.match((await ask(signed(steward.privateJwk))).text, /TASK_STATE_COMPLETED/);

  edges.answerStore = callerHasUsed(DEFAULT_OWN_SESSION_PER_CALLER + 1);
  assert.match((await ask(signed(steward.privateJwk))).text, /has used 28 of Steward's own consultant sessions today/);
});
