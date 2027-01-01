import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  A2A_METHOD,
  ERROR_CODES,
  GET_TASK_METHOD,
  LEGACY_METHODS,
  MAX_MESSAGE_CHARS,
  STREAM_METHOD,
  answer,
  classify,
  formatDate,
  respond,
} from '../src/lib/a2a-responder.mjs';

const digest = JSON.parse(
  readFileSync(fileURLToPath(new URL('../src/data/a2a-digest.json', import.meta.url)), 'utf8')
);

function ids() {
  let n = 0;
  return () => `id-${++n}`;
}

const call = (body, id = 1) =>
  respond(JSON.stringify({ jsonrpc: '2.0', id, method: A2A_METHOD, ...body }), {
    digest,
    newId: ids(),
  });

const ask = (text) => call({ params: { message: { role: 'ROLE_USER', messageId: 'm1', parts: [{ text }] } } });

const legacyAsk = (text, method = LEGACY_METHODS[0]) =>
  respond(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: { message: { role: 'user', messageId: 'm1', parts: [{ kind: 'text', text }] } },
    }),
    { digest, newId: ids() }
  );

const said = (result) => result.payload.result.message.parts[0].text;

test('a valid SendMessage returns a direct Message, not a Task', async () => {
  const result = await ask('What is this site about?');

  assert.equal(result.status, 200);
  assert.equal(result.payload.jsonrpc, '2.0');
  assert.equal(result.payload.id, 1);
  assert.equal(result.payload.error, undefined);

  const { message, task } = result.payload.result;
  assert.equal(task, undefined, 'the v1 has nothing to track, so it must not create a Task');
  assert.equal(message.role, 'ROLE_AGENT');
  assert.equal(message.messageId, 'id-1');
  assert.ok(message.contextId);
  assert.equal(message.parts.length, 1);
  assert.equal(message.parts[0].mediaType, 'text/markdown');
  assert.equal(typeof message.parts[0].text, 'string');
});

test('an inbound contextId is echoed so a client keeps its own thread', async () => {
  const result = await respond(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 'abc',
      method: A2A_METHOD,
      params: { message: { contextId: 'ctx-from-client', parts: [{ text: 'hello' }] } },
    }),
    { digest, newId: ids() }
  );

  assert.equal(result.payload.result.message.contextId, 'ctx-from-client');
  assert.equal(result.payload.id, 'abc');
});

test('the id is echoed exactly, including a string or a null', async () => {
  assert.equal((await call({ params: { message: { parts: [{ text: 'hi' }] } } }, 'req-7')).payload.id, 'req-7');
  assert.equal((await call({ params: { message: { parts: [{ text: 'hi' }] } } }, null)).payload.id, null);
});

test('a request with no id is a notification and gets no body', async () => {
  const result = await respond(
    JSON.stringify({ jsonrpc: '2.0', method: A2A_METHOD, params: { message: { parts: [{ text: 'hi' }] } } }),
    { digest, newId: ids() }
  );
  assert.equal(result.status, 204);
  assert.equal(result.payload, null);
});

test('the 0.x method name is accepted, and the 0.x text part shape with it', async () => {
  for (const method of LEGACY_METHODS) {
    const result = await legacyAsk('What is this site about?', method);
    assert.equal(result.payload.error, undefined, `${method} should be accepted`);
    assert.ok(result.payload.result.parts[0].text.includes('Steward speaking'));
    assert.ok(!/webmaster/i.test(result.payload.result.parts[0].text));
  }
});

test('a legacy alias is answered in the 0.x response shape, not the 1.0 one', async () => {
  for (const method of LEGACY_METHODS) {
    const result = await legacyAsk('What is this site about?', method);

    assert.equal(result.status, 200);
    assert.equal(result.payload.jsonrpc, '2.0');
    assert.equal(result.payload.id, 1);

    const message = result.payload.result;
    assert.equal(message.message, undefined, 'must not wrap the Message the 1.0 way');
    assert.equal(message.kind, 'message', 'the 0.x discriminator the JS compat client reads');
    assert.equal(message.role, 'agent', 'the 0.x Role enum is lowercase');
    assert.equal(message.messageId, 'id-1');
    assert.ok(message.contextId);
    assert.deepEqual(Object.keys(message.parts[0]), ['kind', 'text']);
    assert.equal(message.parts[0].kind, 'text');
    assert.equal(typeof message.parts[0].text, 'string');
  }
});

test('an inbound contextId is echoed on the legacy path too', async () => {
  const result = await respond(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 'abc',
      method: LEGACY_METHODS[0],
      params: { message: { parts: [{ kind: 'text', text: 'hello' }] }, },
    }),
    { digest, newId: ids() }
  );
  assert.equal(result.payload.result.contextId, 'id-2', 'a fresh one when the client sent none');

  const echoed = await respond(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 'abc',
      method: LEGACY_METHODS[0],
      params: { message: { contextId: 'ctx-from-client', parts: [{ kind: 'text', text: 'hello' }] } },
    }),
    { digest, newId: ids() }
  );
  assert.equal(echoed.payload.result.contextId, 'ctx-from-client');
});

test('a current-form SendMessage reply is unchanged by the alias work', async () => {
  const result = await ask('What is this site about?');
  assert.deepEqual(result.payload, {
    jsonrpc: '2.0',
    id: 1,
    result: {
      message: {
        role: 'ROLE_AGENT',
        messageId: 'id-1',
        contextId: 'id-2',
        parts: [{ text: said(result), mediaType: 'text/markdown' }],
      },
    },
  });
  assert.equal(result.outcome, 'ok/site');
});

test('an error on the legacy path stays readable to the client that sent it', async () => {
  const result = await respond(
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: LEGACY_METHODS[0], params: { message: { parts: [] } } }),
    { digest, newId: ids() }
  );

  assert.equal(result.payload.error.code, ERROR_CODES.invalidParams);
  assert.ok(Array.isArray(result.payload.error.data));
  assert.equal(result.payload.error.data[0]['@type'], 'type.googleapis.com/google.rpc.BadRequest');
});

test('a legacy call is countable in the log line, separately from a current-form one', async () => {
  assert.equal((await legacyAsk('What is this site about?')).outcome, 'legacy/ok/site');
  assert.equal((await ask('What is this site about?')).outcome, 'ok/site');

  const noParams = await respond(JSON.stringify({ jsonrpc: '2.0', id: 1, method: LEGACY_METHODS[0] }), {
    digest,
    newId: ids(),
  });
  assert.equal(noParams.outcome, 'legacy/invalid-params/no-params');

  const noText = await respond(
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: LEGACY_METHODS[0], params: {} }),
    { digest, newId: ids() }
  );
  assert.equal(noText.outcome, 'legacy/invalid-params/no-text');
});

test('malformed JSON returns -32700 and says what failed', async () => {
  const result = await respond('{"jsonrpc": "2.0", oops', { digest, newId: ids() });

  assert.equal(result.status, 200, 'a JSON-RPC error rides a 200; the HTTP call itself succeeded');
  assert.equal(result.payload.id, null);
  assert.equal(result.payload.error.code, ERROR_CODES.parse);
  assert.match(result.payload.error.message, /did not parse as JSON/);
  assert.ok(Array.isArray(result.payload.error.data));
  assert.equal(result.payload.error.data[0]['@type'], 'type.googleapis.com/google.rpc.ErrorInfo');
  assert.equal(result.payload.error.data[0].reason, 'INVALID_JSON');
});

test('an unknown method returns -32601 naming the methods that work', async () => {
  const result = await respond(
    JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'NoSuchMethod', params: {} }),
    { digest, newId: ids() }
  );

  assert.equal(result.payload.error.code, ERROR_CODES.methodNotFound);
  assert.match(result.payload.error.message, /"NoSuchMethod"/, 'names what was asked for');
  assert.match(result.payload.error.message, /"SendMessage"/, 'names what would have worked');
  assert.match(result.payload.error.message, /"GetTask"/, 'and names the other one');
  assert.match(result.payload.error.message, /four methods/);
  assert.doesNotMatch(result.payload.error.message, /Streaming,/, 'streaming is no longer listed as missing');

  const info = result.payload.error.data[0];
  assert.equal(info['@type'], 'type.googleapis.com/google.rpc.ErrorInfo');
  assert.equal(info.reason, 'METHOD_NOT_FOUND');
  assert.equal(info.metadata.supported, `${A2A_METHOD},${STREAM_METHOD},${GET_TASK_METHOD},CancelTask`);
  assert.match(info.metadata.acceptedAliases, /tasks\/get/, 'the 0.x spellings are listed too');
  assert.doesNotMatch(info.metadata.acceptedAliases, /message\/stream/, 'the streaming send has no 0.x alias');
  assert.match(info.metadata.agentCard, /\/\.well-known\/agent-card\.json$/);

  const legacy = await respond(
    JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'message/stream', params: {} }),
    { digest, newId: ids() }
  );
  assert.equal(legacy.payload.error.code, ERROR_CODES.methodNotFound);
});

test('SubscribeToTask and ListTasks are refused by name, as unsupported, with the call that reads a task', async () => {
  for (const method of ['SubscribeToTask', 'ListTasks']) {
    const result = await respond(JSON.stringify({ jsonrpc: '2.0', id: 9, method, params: {} }), { digest, newId: ids() });
    assert.equal(result.outcome, `unsupported-operation/${method}`);
    assert.equal(result.payload.error.code, ERROR_CODES.unsupportedOperation);
    assert.match(result.payload.error.message, /GetTask/);
    assert.deepEqual(result.payload.error.data[0].metadata, { requested: method, use: 'GetTask' });
  }
});

test('a bad envelope with no id is an error with a null id, because it is not a notification', async () => {
  const result = await respond(JSON.stringify({ method: A2A_METHOD }), { digest, newId: ids() });
  assert.equal(result.status, 200);
  assert.equal(result.payload.id, null);
  assert.equal(result.payload.error.code, ERROR_CODES.invalidRequest);
});

test('the two skills that continue no task refuse a task id', async () => {
  for (const skill of ['ask-about-site', 'audit-a-site']) {
    const send = (taskId) =>
      respond(
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: A2A_METHOD, params: { message: { taskId, parts: [{ text: 'audit example.com' }], metadata: { skill } } } }),
        { digest, newId: ids(), audit: {} }
      );
    const unknown = await send('made-up');
    assert.equal(unknown.payload.error.code, ERROR_CODES.taskNotFound);
    assert.match(unknown.payload.error.message, new RegExp(skill));
    const audit = await send('steward-audit-example.com-deep-1a2b3c4d');
    assert.equal(audit.payload.error.code, ERROR_CODES.unsupportedOperation);
  }
});

test('a bad envelope returns -32600 with a request that would have worked', async () => {
  const result = await respond(JSON.stringify({ id: 1, method: A2A_METHOD }), { digest, newId: ids() });

  assert.equal(result.payload.error.code, ERROR_CODES.invalidRequest);
  assert.match(result.payload.error.message, /"jsonrpc":"2\.0"/, 'shows a working call');
  const violations = result.payload.error.data[0];
  assert.equal(violations['@type'], 'type.googleapis.com/google.rpc.BadRequest');
  assert.deepEqual(violations.fieldViolations, [
    { field: 'jsonrpc', description: 'Must be exactly "2.0".' },
  ]);
});

test('a batch request is refused by name rather than half-handled', async () => {
  const result = await respond(JSON.stringify([{ jsonrpc: '2.0', id: 1, method: A2A_METHOD }]), {
    digest,
    newId: ids(),
  });
  assert.equal(result.payload.error.code, ERROR_CODES.invalidRequest);
  assert.match(result.payload.error.message, /batch/);
  assert.equal(result.payload.error.data[0].reason, 'BATCH_NOT_SUPPORTED');
});

test('a message with no text returns -32602 pointing at the field', async () => {
  for (const [params, field] of [
    [{}, 'message'],
    [{ message: {} }, 'message.parts'],
    [{ message: { parts: [] } }, 'message.parts'],
    [{ message: { parts: [{ text: '   ' }] } }, 'message.parts'],
  ]) {
    const result = await call({ params });
    assert.equal(result.payload.error.code, ERROR_CODES.invalidParams, JSON.stringify(params));
    const violations = result.payload.error.data[0];
    assert.equal(violations['@type'], 'type.googleapis.com/google.rpc.BadRequest');
    assert.equal(violations.fieldViolations[0].field, field, JSON.stringify(params));
  }
});

test('missing params is distinguished from a message with no text', async () => {
  const result = await call({});
  assert.equal(result.payload.error.code, ERROR_CODES.invalidParams);
  assert.equal(result.payload.error.data[0].fieldViolations[0].field, 'params');
  assert.match(result.payload.error.message, /SendMessageRequest/);
});

test('every intent answers from the digest and cites a real site URL', async () => {
  const questions = {
    site: 'What is this site about?',
    writing: 'What has Matt written recently?',
    projects: 'What projects has he built?',
    changelog: 'What has shipped on this site lately?',
    surfaces: 'What agent-readable surfaces does this site expose?',
    scorecard: 'What is the accessibility score?',
    person: 'Who is Matt Pyle?',
  };

  for (const [intent, question] of Object.entries(questions)) {
    assert.equal(answer(question, digest).intent, intent, `"${question}" should answer as ${intent}`);

    const reply = said(await ask(question));
    assert.match(reply, /https:\/\/www\.mattpyle\.com/, `${intent} reply should cite a site URL`);
    assert.ok(reply.length > 120, `${intent} reply should say something`);
    assert.doesNotMatch(reply, /undefined|NaN|\[object Object\]/, `${intent} reply leaked a value`);
  }
});

test('the responder writes no em dashes of its own', async () => {
  const scrub = (value) =>
    typeof value === 'string'
      ? value.replaceAll('—', '-')
      : Array.isArray(value)
        ? value.map(scrub)
        : value && typeof value === 'object'
          ? Object.fromEntries(Object.entries(value).map(([key, child]) => [key, scrub(child)]))
          : value;

  const scrubbed = scrub(digest);
  for (const question of [
    'What is this site about?',
    'What has Matt written recently?',
    'What projects has he built?',
    'What shipped lately?',
    'What agent surfaces does this expose?',
    'What is the accessibility score?',
    'Who is Matt Pyle?',
    'zzzz qqqq',
  ]) {
    assert.doesNotMatch(answer(question, scrubbed).text, /—/, `em dash in the reply to "${question}"`);
  }
});

test('the writing answer lists the real posts, newest first, with markdown URLs offered', async () => {
  const reply = said(await ask('What has Matt written recently?'));

  for (const article of digest.writing) {
    assert.ok(reply.includes(article.title), `missing "${article.title}"`);
    assert.ok(reply.includes(article.url), `missing ${article.url}`);
  }
  const positions = digest.writing.map((article) => reply.indexOf(article.title));
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b), 'newest first');
  assert.match(reply, /Accept: text\/markdown/);
});

test('the changelog answer says what it truncated instead of implying that is everything', async () => {
  const reply = said(await ask('What shipped lately?'));
  assert.ok(reply.includes(String(digest.counts.changelog)), 'states the full count');
  assert.ok(reply.includes(String(digest.counts.changelogListed)), 'states how many it listed');
  assert.ok(reply.includes(digest.changelog[0].title));
});

test('the scorecard answer refuses to quote a number it does not have', async () => {
  const reply = said(await ask('How does this site score on Lighthouse?'));
  assert.match(reply, /will not quote you a number/);
  assert.match(reply, /https:\/\/www\.mattpyle\.com\/scorecard/);
  assert.doesNotMatch(reply, /\b100\b|\b9[0-9]\b/, 'must not invent a score');
});

test('an unrecognised question says so and hands over the orientation answer', async () => {
  const reply = said(await ask('zzzz qqqq'));
  assert.match(reply, /did not recognise the question/);
  assert.match(reply, /Sections/);
  assert.doesNotMatch(said(await ask('What is this site about?')), /did not recognise/);
});

test('the question a real caller missed routes to the surfaces answer', async () => {
  for (const question of [
    'What experiments on agent-facing web standards does this site run?',
    'What agent standards is this site experimenting with?',
    'Is this site a testbed for agentic web standards?',
    'What emerging standards do you experiment with here?',
    'What agentic experiments run here?',
  ]) {
    assert.equal(classify(question)?.id, 'surfaces', `"${question}" should route to surfaces`);
  }

  const reply = said(await ask('What experiments on agent-facing web standards does this site run?'));
  assert.match(reply, /What this site hands to agents/);
  assert.doesNotMatch(reply, /did not recognise the question/);
});

test('the surfaces vocabulary does not pull questions that route correctly today', async () => {
  for (const [question, expected] of [
    ['What shipped recently?', 'changelog'],
    ['What articles has he written about standards?', 'writing'],
    ['What experimental builds are on the shelf?', 'projects'],
    ['What is the accessibility score?', 'scorecard'],
    ['Who is Matt Pyle and what is his background?', 'person'],
  ]) {
    assert.equal(classify(question)?.id, expected, `"${question}" should stay ${expected}`);
  }

  assert.equal(classify('What is this site about?'), null);
});

test('a missed intent is countable in the log line, separately from an oriented one', async () => {
  assert.equal((await ask('zzzz qqqq')).outcome, 'ok/site-unrecognised');
  assert.equal((await ask('What is this site about?')).outcome, 'ok/site');
  assert.equal((await legacyAsk('zzzz qqqq')).outcome, 'legacy/ok/site-unrecognised');

  assert.equal((await ask('zzzz qqqq')).outcome.split('/').length, 2);
  assert.equal((await ask('What agent-readable surfaces does this site expose?')).outcome, 'ok/surfaces');

  assert.match(said(await ask('zzzz qqqq')), /Sections/);
  assert.match(said(await ask('zzzz qqqq')), /did not recognise the question/);
  assert.doesNotMatch(said(await ask('What is this site about?')), /did not recognise/);
});

test('keyword matching does not fire on substrings', async () => {
  assert.equal(classify('where is the blog?')?.id, 'writing');
  assert.equal(classify('what is in the log?')?.id, 'changelog');
});

test('every reply carries its own provenance, so it survives being quoted', async () => {
  for (const question of ['What is this site about?', 'What has shipped lately?', 'Who is Matt?']) {
    assert.match(said(await ask(question)), /Compiled from this site's own published content/);
  }
});

test('the answer is a pure function of the question and the digest', async () => {
  assert.equal(answer('what shipped?', digest).text, answer('what shipped?', digest).text);
});

test('an empty digest degrades to prose rather than to a crash', async () => {
  const empty = {
    ...digest,
    writing: [],
    projects: [],
    changelog: [],
    counts: { writing: 0, projects: 0, changelog: 0, changelogListed: 0 },
  };
  assert.match(answer('what has he written?', empty).text, /nothing is published/i);
  assert.match(answer('what projects?', empty).text, /Nothing on the projects shelf/);
  assert.match(answer('what shipped?', empty).text, /log book is empty/);
});

test('dates render the same everywhere, regardless of the region the function wakes up in', async () => {
  assert.equal(formatDate('2026-07-18T00:00:00.000Z'), '18 Jul 2026');
  assert.equal(formatDate('2026-01-02T23:59:59.000Z'), '2 Jan 2026');
  assert.equal(formatDate('not a date'), 'not a date');
});

test('page URLs in the answers carry the trailing slash', async () => {
  for (const q of ['What are your projects?', 'What changed on the site recently?']) {
    const text = said(await ask(q));
    const urls = [...text.matchAll(/https:\/\/www\.mattpyle\.com\/[^\s)<>]*/g)];
    assert.ok(urls.length > 0, `${q}: found no URL to check`);
    for (const [url] of urls) {
      const path = url.replace(/#.*$/, '').replace(/[.,;:]+$/, '');
      assert.ok(path.endsWith('/') || /\.[a-z]+$/i.test(path), `${q}: ${path} lacks a trailing slash`);
    }
  }
});

test('every skill refuses a message over the limit before it spends or starts anything', async () => {
  const untouched = () => assert.fail('a refused message reached the work behind a skill');
  const audit = { originFor: untouched, checkLimit: untouched, runFast: untouched, startDeep: untouched };
  const consultant = { checkLimit: untouched, engine: {} };
  const text = 'a'.repeat(MAX_MESSAGE_CHARS + 1);

  for (const skill of ['audit-a-site', 'ask-about-site', 'consult-on-a-site', undefined]) {
    const metadata = skill ? { skill, target: 'example.com' } : {};
    const { payload } = await respond(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: A2A_METHOD,
        params: { message: { role: 'ROLE_USER', messageId: 'm1', parts: [{ text }], metadata } },
      }),
      { digest, newId: ids(), audit, consultant }
    );
    assert.equal(payload.error?.code, ERROR_CODES.invalidParams, skill);
    assert.equal(payload.error.data[0].fieldViolations[0].field, 'message.parts', skill);
  }
});

test('a message at the limit is answered', async () => {
  const result = await ask('a'.repeat(MAX_MESSAGE_CHARS));
  assert.equal(result.payload.error, undefined);
});
