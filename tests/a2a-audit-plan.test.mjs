import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { validate } from '../scripts/lib/json-schema.mjs';
import { AUDIT_PLAN_SCHEMA_URL, acceptedPartsFrom } from '../src/lib/a2a-consultant-skill.mjs';
import { STREAM_METHOD, respond, respondOrStream } from '../src/lib/a2a-responder.mjs';
import { consultantTaskIdFor } from '../src/lib/consultant-task-id.mjs';

const schema = JSON.parse(readFileSync(new URL('../public/a2a/audit-plan.v1.json', import.meta.url), 'utf8'));
const SESSION = consultantTaskIdFor('3f2a9c1e-0000-4000-8000-123456789abc');
const TEXT = 'Start with the sitemap.';
const PLANS = [
  {
    site: 'https://example.com',
    audit: 'fast',
    fixes: [{ check: 'sitemap', severity: 'high', category: 'crawlability', fix: 'Publish a sitemap.', why: 'Agents find pages with it.' }],
  },
];
const DATA = { schema: AUDIT_PLAN_SCHEMA_URL, plans: PLANS };
const textPart = { text: TEXT, mediaType: 'text/markdown' };
const dataPart = { data: DATA, mediaType: 'application/json' };

function context(...replies) {
  const entries = replies.map((reply, index) => ({ turn: index + 1, text: TEXT, ...reply }));
  return {
    digest: {},
    newId: () => 'id',
    now: () => '2026-12-31T00:00:00.000Z',
    version: '1.0',
    consultant: {
      checkLimit: async () => ({ allowed: true }),
      engine: {
        start: async () => ({ workflowId: SESSION }),
        read: async () => ({
          execution: 'RUNNING',
          status: { turn_active: false, pending_turns: [], pending_callbacks: [], pending_approvals: [], close_reason: null },
          session: { turns: entries.length, ended: null, lastReply: entries.at(-1), replies: entries },
        }),
      },
    },
  };
}

const body = (method, params) => JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
const message = (acceptedOutputModes) => ({
  message: { role: 'ROLE_USER', messageId: 'm1', parts: [{ text: 'Check example.com' }] },
  ...(acceptedOutputModes ? { configuration: { acceptedOutputModes } } : {}),
});
const partsOf = async (modes, reply = { plans: PLANS }) =>
  (await respond(body('SendMessage', message(modes)), context(reply))).payload.result.task.artifacts[0].parts;

test('the schema file names its own address, and the data part holds to it', () => {
  assert.equal(schema.$id, AUDIT_PLAN_SCHEMA_URL);
  assert.equal(schema.properties.schema.const, AUDIT_PLAN_SCHEMA_URL);
  assert.deepEqual(validate(DATA, schema, schema), []);
  assert.deepEqual(validate({ ...DATA, plans: [{ ...PLANS[0], fixes: [] }] }, schema, schema), []);
  const broken = [{ ...DATA, schema: 'https://example.com' }, { ...DATA, plans: [] }, { ...DATA, plans: [{ ...PLANS[0], fixes: [{ check: 'sitemap' }] }] }, { ...DATA, plans: [{ ...PLANS[0], fixes: Array(6).fill(PLANS[0].fixes[0]) }] }];
  for (const data of broken) assert.notDeepEqual(validate(data, schema, schema), [], JSON.stringify(data));
});

test('an audit answer carries the text first and the plan as data second', async () => {
  assert.deepEqual(await partsOf(), [textPart, dataPart]);
});

test('a caller gets the parts it accepts', async () => {
  for (const modes of [['application/json'], ['Application/JSON; charset=utf-8'], ['application/*']]) {
    assert.deepEqual(await partsOf(modes), [dataPart], modes[0]);
  }
  for (const modes of [['text/plain'], ['text/markdown'], ['text']]) assert.deepEqual(await partsOf(modes), [textPart], modes[0]);
  for (const modes of [[], ['*/*'], ['text/plain', 'application/json']]) assert.deepEqual(await partsOf(modes), [textPart, dataPart]);
});

test('an answer with no plan is text, even for a caller that accepts only JSON', async () => {
  assert.deepEqual(await partsOf(['application/json'], {}), [textPart]);
  assert.deepEqual(await partsOf(['application/json'], { plans: [] }), [textPart]);
  assert.deepEqual(await partsOf(['image/png']), [textPart]);
});

test('an output list that is not a list of strings accepts everything', () => {
  for (const acceptedOutputModes of [null, 'application/json', [7, null]]) {
    assert.deepEqual(acceptedPartsFrom({ configuration: { acceptedOutputModes } }), { text: true, data: true });
  }
});

test('a later read of the turn still has its plan, and a turn with no audit has none', async () => {
  const read = async (turn) => (await respond(body('GetTask', { id: `${SESSION}-t${turn}` }), context({ plans: PLANS }, {}))).payload.result.artifacts[0].parts;
  assert.deepEqual(await read(1), [textPart, dataPart]);
  assert.deepEqual(await read(2), [textPart]);
});

test('a stream sends the same parts as a waiting send', async () => {
  const artifactFor = async (modes) => {
    const { events } = await respondOrStream(body(STREAM_METHOD, message(modes)), context({ plans: PLANS }));
    for await (const { result } of events) if (result.artifactUpdate) return result.artifactUpdate.artifact.parts;
  };
  assert.deepEqual(await artifactFor(), [textPart, dataPart]);
  assert.deepEqual(await artifactFor(['application/json']), [dataPart]);
});

test('a 0.3 caller gets a 0.3 data part', async () => {
  const params = { message: { role: 'user', messageId: 'm1', parts: [{ kind: 'text', text: 'Check example.com' }] } };
  const { payload } = await respond(body('message/send', params), context({ plans: PLANS }));
  assert.deepEqual(payload.result.artifacts[0].parts, [{ kind: 'text', text: TEXT }, { kind: 'data', data: DATA }]);
});
