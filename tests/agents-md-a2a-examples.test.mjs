import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { respond } from '../src/lib/a2a-responder.mjs';
import { consultantTaskIdFor } from '../src/lib/consultant-task-id.mjs';

const guide = readFileSync(new URL('../public/agents.md', import.meta.url), 'utf8');
const calls = [...guide.matchAll(/curl -sS https:\/\/www\.mattpyle\.com\/a2a[^]*?-d '([^']+)'/g)].map(([command, body]) => ({ command, body }));
const SESSION = consultantTaskIdFor('3f2a9c1e-0000-4000-8000-123456789abc');

function sessionEngine() {
  const replies = [];
  const answer = (text) => replies.push({ turn: replies.length + 1, text: `Answer to: ${text}` });
  return {
    start: async (text) => (answer(text), { workflowId: SESSION }),
    send: async (id, text) => (assert.equal(id, SESSION), answer(text), { turn_number: replies.length }),
    read: async (id) => {
      assert.equal(id, SESSION);
      return {
        execution: 'RUNNING',
        status: { turn_active: false, pending_turns: [], pending_callbacks: [], pending_approvals: [], close_reason: null },
        session: { turns: replies.length, ended: null, lastReply: replies.at(-1), replies: [...replies] },
      };
    },
  };
}

/**
 * @param {string} body
 * @param {any} first
 */
const filledFrom = (body, first) =>
  body.replace(/<result\.([\w.]+) from the first reply>/g, (_, path) => path.split('.').reduce((value, key) => value[key], first));

test('every /a2a example names the A2A version it speaks', () => {
  assert.equal(calls.length, 2);
  for (const { command } of calls) assert.match(command, /-H 'A2A-Version: 1\.0'/);
});

test('the follow-up example, run as written, continues the first session, whose first turn GetTask still reads', async () => {
  const consultant = { checkLimit: async () => ({ allowed: true }), engine: sessionEngine() };
  const run = async (body) => (await respond(body, { digest: {}, newId: () => 'id', version: '1.0', consultant })).payload;

  const first = (await run(calls[0].body)).result;
  const followUp = filledFrom(calls[1].body, first);
  assert.doesNotMatch(followUp, /<|undefined/);

  const second = (await run(followUp)).result.task;
  assert.equal(second.contextId, first.task.contextId);
  assert.equal(second.id, `${SESSION}-t2`);
  assert.equal(second.artifacts[0].parts[0].text, 'Answer to: What should I do after that?');

  const read = { jsonrpc: '2.0', id: 3, method: 'GetTask', params: { id: first.task.id } };
  const earlier = (await run(JSON.stringify(read))).result;
  assert.equal(earlier.id, `${SESSION}-t1`);
  assert.deepEqual(earlier.artifacts, first.task.artifacts);
});
