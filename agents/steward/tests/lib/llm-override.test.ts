import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';

process.env.STEWARD_MODEL = 'claude-named-for-review';
process.env.STEWARD_FIX_LOG_MODEL = 'claude-named-for-fix-log';
process.env.ANTHROPIC_API_KEY = 'test-key';
const { callRubric, fixLogSend } = await import('../../src/lib/llm.js');

test('a model named in the environment is used with no lookup', async (t) => {
  const asked: string[] = [];
  const realFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  globalThis.fetch = async (input, init) => {
    assert.ok(!String(input).includes('/v1/models'), 'no model list request');
    asked.push(JSON.parse(String(init?.body)).model);
    return Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'stop here' } }, { status: 400 });
  };

  await assert.rejects(
    callRubric({ rubric: { name: 'test', path: 'test.md', sha256: '', content: 'Reply {}.' }, userContent: 'x', schema: z.object({}) }),
  );
  await assert.rejects(fixLogSend()('system', [{ role: 'user', content: 'x' }]));

  assert.deepEqual(asked, ['claude-named-for-review', 'claude-named-for-fix-log']);
});
