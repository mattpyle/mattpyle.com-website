import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { callRubric, fixLogSend } from '../../src/lib/llm.js';

test('neither model call sends a sampling setting', async (t) => {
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
    });
  };

  await callRubric({
    rubric: { name: 'test', path: 'test.md', sha256: '', content: 'Reply {}.' },
    userContent: 'x',
    schema: z.object({}),
  });
  await fixLogSend('claude-sonnet-4-6')('system', [{ role: 'user', content: 'x' }]);

  assert.equal(bodies.length, 2);
  for (const body of bodies) {
    assert.deepEqual(Object.keys(body).sort(), ['max_tokens', 'messages', 'model', 'system']);
  }
});
