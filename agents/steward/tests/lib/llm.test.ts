import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { callRubric, fixLogSend } from '../../src/lib/llm.js';

function streamed(message: Record<string, unknown>): Response {
  const { content, stop_reason, stop_details, usage } = message as {
    content: { text: string }[];
    stop_reason: string;
    stop_details?: unknown;
    usage: unknown;
  };
  const events = [
    { type: 'message_start', message: { ...message, content: [], stop_reason: null, stop_details: null } },
    ...content.flatMap((block, index) => [
      { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } },
      { type: 'content_block_stop', index },
    ]),
    { type: 'message_delta', delta: { stop_reason, stop_details }, usage },
    { type: 'message_stop' },
  ];
  const body = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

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
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    const message = {
      id: 'msg_test',
      type: 'message',
      role: 'assistant',
      model: 'test-model',
      content: [{ type: 'text', text: '{}' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
      ...reply,
    };
    return body.stream ? streamed(message) : Response.json(message);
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
  assert.deepEqual(Object.keys(reviewBody).sort(), ['max_tokens', 'messages', 'model', 'output_config', 'stream', 'system', 'thinking']);
  assert.equal(reviewBody.stream, true);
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

  await assert.rejects(review(), /hit max_tokens \(24000\)/);
});
