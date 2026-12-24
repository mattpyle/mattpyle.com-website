import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationFailure, CancelledFailure } from '@temporalio/activity';
import { z } from 'zod';

process.env.STEWARD_MODEL = '';
process.env.STEWARD_FIX_LOG_MODEL = '';
const { callRubric, fixLogSend } = await import('../../src/lib/llm.js');

const listed = (id: string, line: string, lifecycle: string) => ({ type: 'model', id, line, lifecycle });
const MODELS = [
  listed('claude-opus-newest', 'opus', 'active'),
  listed('claude-sonnet-deprecated', 'sonnet', 'deprecated'),
  listed('claude-sonnet-newest', 'sonnet', 'active'),
  listed('claude-sonnet-older', 'sonnet', 'active'),
];
const modelList = (models = MODELS) => Response.json({ data: models, has_more: false });
const isModelList = (input: unknown) => String(input).includes('/v1/models');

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

function fakeModel(t: TestContext, reply: Record<string, unknown> = {}, list: () => Response = modelList) {
  const bodies: Record<string, unknown>[] = [];
  const seen = { bodies, lookups: 0 };
  const realFetch = globalThis.fetch;
  const realKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'test-key';
  t.after(() => {
    globalThis.fetch = realFetch;
    if (realKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = realKey;
  });
  globalThis.fetch = async (input, init) => {
    if (isModelList(input)) {
      seen.lookups++;
      return list();
    }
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
  return seen;
}

const review = () =>
  callRubric({
    rubric: { name: 'test', path: 'test.md', sha256: '', content: 'Reply {}.' },
    userContent: 'x',
    schema: z.object({}),
  });

test('neither call sends an effort, a thinking or a sampling setting', async (t) => {
  const { bodies } = fakeModel(t);

  await review();
  await fixLogSend()('system', [{ role: 'user', content: 'x' }]);

  assert.equal(bodies.length, 2);
  const [reviewBody, fixLogBody] = bodies;
  assert.deepEqual(Object.keys(reviewBody).sort(), ['max_tokens', 'messages', 'model', 'stream', 'system']);
  assert.deepEqual(Object.keys(fixLogBody).sort(), ['max_tokens', 'messages', 'model', 'system']);
});

test('with no model named, each call looks up the newest active Sonnet', async (t) => {
  const seen = fakeModel(t);

  const reviewed = await review();
  await fixLogSend()('system', [{ role: 'user', content: 'x' }]);

  assert.deepEqual(seen.bodies.map((body) => body.model), ['claude-sonnet-newest', 'claude-sonnet-newest']);
  assert.equal(seen.lookups, 2);
  assert.equal(reviewed.model, 'test-model', 'the review records the model that answered, not the one asked for');
});

function sortedAs(type: string, nonRetryable: boolean, message?: RegExp) {
  return (err: unknown) => {
    assert.ok(err instanceof ApplicationFailure, `expected an ApplicationFailure, got ${String(err)}`);
    assert.equal(err.type, type);
    assert.equal(err.nonRetryable, nonRetryable);
    if (message) assert.match(err.message, message);
    return true;
  };
}

function failingModel(t: TestContext, fail: () => Promise<Response>): { calls: number } {
  const seen = { calls: 0 };
  const realFetch = globalThis.fetch;
  const realKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'test-key';
  t.after(() => {
    globalThis.fetch = realFetch;
    if (realKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = realKey;
  });
  globalThis.fetch = async (input) => {
    if (isModelList(input)) return modelList();
    seen.calls++;
    return fail();
  };
  return seen;
}

test('a refused review fails naming the refusal, and is not retried', async (t) => {
  fakeModel(t, { content: [], stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber', explanation: null } });

  await assert.rejects(review(), sortedAs('ModelRefused', true, /refused the review request \(stop_reason "refusal", category: cyber\)/));
});

test('a review that stops at max_tokens fails naming the limit, and is not retried', async (t) => {
  fakeModel(t, { stop_reason: 'max_tokens' });

  await assert.rejects(review(), sortedAs('ModelTruncated', true, /hit max_tokens \(24000\)/));
});

test('a review with no model key is not retried', async (t) => {
  const realKey = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  t.after(() => {
    if (realKey !== undefined) process.env.ANTHROPIC_API_KEY = realKey;
  });

  await assert.rejects(review(), sortedAs('ModelKeyMissing', true, /ANTHROPIC_API_KEY is not set/));
});

test('a review the API answers with a 400 is not retried', async (t) => {
  failingModel(t, async () =>
    Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'bad request' } }, { status: 400 }),
  );

  await assert.rejects(review(), sortedAs('ModelRequestRefused', true));
});

test('a review that cannot reach the API is retried by Temporal, and only by Temporal', async (t) => {
  const seen = failingModel(t, async () => {
    throw new TypeError('fetch failed');
  });

  await assert.rejects(review(), sortedAs('ModelUnavailable', false));
  assert.equal(seen.calls, 1);
});

test('an aborted fix-log call rejects with the signal\'s reason', async (t) => {
  const reason = new CancelledFailure('CANCELLED');
  const controller = new AbortController();
  failingModel(
    t,
    () =>
      new Promise<Response>((_resolve, reject) => {
        const bound = setTimeout(() => reject(new Error('the held request was never aborted')), 3_000);
        setImmediate(() => controller.abort(reason));
        controller.signal.addEventListener('abort', () => {
          clearTimeout(bound);
          reject(controller.signal.reason);
        });
      }),
  );

  await assert.rejects(
    fixLogSend('claude-sonnet-4-6')('system', [{ role: 'user', content: 'x' }], { signal: controller.signal }),
    (err) => {
      assert.equal(err, reason);
      return true;
    },
  );
});

const calls = {
  review,
  'fix log draft': () => fixLogSend()('system', [{ role: 'user', content: 'x' }]),
};

const lookupFailures = {
  'an overloaded API': {
    list: () => Response.json({ type: 'error', error: { type: 'overloaded_error', message: 'busy' } }, { status: 529 }),
    type: 'ModelUnavailable',
    nonRetryable: false,
  },
  'a refused key': {
    list: () => Response.json({ type: 'error', error: { type: 'authentication_error', message: 'no' } }, { status: 401 }),
    type: 'ModelRequestRefused',
    nonRetryable: true,
  },
  'a list with no active Sonnet': {
    list: () => modelList(MODELS.slice(0, 2)),
    type: 'ModelUnavailable',
    nonRetryable: false,
  },
};

for (const [caller, call] of Object.entries(calls)) {
  for (const [name, failure] of Object.entries(lookupFailures)) {
    test(`a ${caller} whose lookup meets ${name} asks no model, and works on the next attempt`, async (t) => {
      let list = failure.list;
      const seen = fakeModel(t, {}, () => list());

      await assert.rejects(call(), sortedAs(failure.type, failure.nonRetryable));
      assert.equal(seen.bodies.length, 0);

      list = modelList;
      await call();
      assert.equal(seen.bodies[0]!.model, 'claude-sonnet-newest');
    });
  }
}
