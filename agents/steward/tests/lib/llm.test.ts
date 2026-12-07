import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { callRubric, fixLogSend } from '../../src/lib/llm.js';

function fakeModel(t: TestContext, reply: Record<string, unknown> = {}): Record<string, unknown>[] {
  const bodies: Record<string, unknown>[] = [];
  const realFetch = globalThis.fetch;
  const realKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'test-key';
  t.after(() => {
    globalThis.fetch = realFetch;
    if (realKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = realKey;
  });
  globalThis.fetch = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({
      id: 'msg_test',
      type: 'message',
      role: 'assistant',
      model: 'test-model',
      content: [{ type: 'text', text: '{}' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
      ...reply,
    });
  };
  return bodies;
}

const review = () =>
  callRubric({
    rubric: { name: 'test', path: 'test.md', sha256: '', content: 'Reply {}.' },
    userContent: 'x',
    schema: z.object({}),
  });

test('the review call states its thinking and effort, and neither call sends a sampling setting', async (t) => {
  const bodies = fakeModel(t);

  await review();
  await fixLogSend('claude-sonnet-4-6')('system', [{ role: 'user', content: 'x' }]);

  assert.equal(bodies.length, 2);
  const [reviewBody, fixLogBody] = bodies;
  assert.deepEqual(Object.keys(reviewBody).sort(), ['max_tokens', 'messages', 'model', 'output_config', 'system', 'thinking']);
  assert.deepEqual(reviewBody.thinking, { type: 'adaptive' });
  assert.deepEqual(reviewBody.output_config, { effort: 'medium' });
  assert.deepEqual(Object.keys(fixLogBody).sort(), ['max_tokens', 'messages', 'model', 'system']);
});

test('a refused review fails naming the refusal', async (t) => {
  fakeModel(t, { content: [], stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber', explanation: null } });

  await assert.rejects(review(), /refused the review request \(stop_reason "refusal", category: cyber\)/);
});

test('a review that stops at max_tokens fails naming the limit', async (t) => {
  fakeModel(t, { stop_reason: 'max_tokens' });

  await assert.rejects(review(), /hit max_tokens \(20000\)/);
});
