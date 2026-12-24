import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CancelledFailure } from '@temporalio/activity';
import { MockActivityEnvironment } from '@temporalio/testing';

const fixtures = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
process.env.STEWARD_SITE_DIR = fixtures;

const { editorialPass, eprimeAlternativesPass } = await import('../../src/activities/editorial.js');

const NEVER_ABORTED_AFTER_MS = 3_000;

function streamedText(text: string): Response {
  const message = {
    id: 'msg_test',
    type: 'message',
    role: 'assistant',
    model: 'test-model',
    content: [],
    stop_reason: null,
    stop_details: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  const events = [
    { type: 'message_start', message },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_details: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];
  const body = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

interface HeldModel {
  requests: number;
  aborted: boolean;
}

function holdRequest(n: number, env: MockActivityEnvironment, replies: string[], t: TestContext): HeldModel {
  const seen: HeldModel = { requests: 0, aborted: false };
  const realFetch = globalThis.fetch;
  const realKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'test-key';
  t.after(() => {
    globalThis.fetch = realFetch;
    if (realKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = realKey;
  });
  globalThis.fetch = async (input, init) => {
    if (String(input).includes('/v1/models')) {
      return Response.json({ data: [{ id: 'claude-sonnet-test', line: 'sonnet', lifecycle: 'active' }], has_more: false });
    }
    seen.requests++;
    if (seen.requests !== n) return streamedText(replies[seen.requests - 1] ?? '{}');
    const signal = init?.signal;
    return new Promise<Response>((_resolve, reject) => {
      const bound = setTimeout(() => reject(new Error('the held request was never aborted')), NEVER_ABORTED_AFTER_MS);
      signal?.addEventListener('abort', () => {
        seen.aborted = true;
        clearTimeout(bound);
        reject(signal.reason);
      });
      setImmediate(() => env.cancel());
    });
  };
  return seen;
}

test('a cancelled editorialPass aborts its model stream and rejects with the cancellation', async (t) => {
  const env = new MockActivityEnvironment();
  const seen = holdRequest(1, env, [], t);

  await assert.rejects(env.run(editorialPass, 'posts/known-good.md', 'claims-structure'), (err) => {
    assert.ok(err instanceof CancelledFailure, `expected a CancelledFailure, got ${String(err)}`);
    return true;
  });
  assert.equal(seen.aborted, true);
});

test('a cancelled ai-tells pass aborts its model stream and rejects with the cancellation', async (t) => {
  const env = new MockActivityEnvironment();
  const seen = holdRequest(1, env, [], t);

  await assert.rejects(env.run(editorialPass, 'posts/known-good.md', 'ai-tells'), (err) => {
    assert.ok(err instanceof CancelledFailure, `expected a CancelledFailure, got ${String(err)}`);
    return true;
  });
  assert.equal(seen.aborted, true);
});

test('a cancel during the second callRubric attempt aborts that request', async (t) => {
  const env = new MockActivityEnvironment();
  const seen = holdRequest(2, env, ['not json'], t);

  await assert.rejects(
    env.run(eprimeAlternativesPass, {
      file: 'posts/known-good.md',
      eprimeFindings: [
        { id: 'vale-1', pass: 'vale', severity: 'flag', message: 'write-good.E-Prime (suggestion): try to avoid "is"', file: 'posts/known-good.md', line: 20 },
      ],
    }),
    (err) => {
      assert.ok(err instanceof CancelledFailure, `expected a CancelledFailure, got ${String(err)}`);
      return true;
    },
  );
  assert.equal(seen.requests, 2);
  assert.equal(seen.aborted, true);
});
