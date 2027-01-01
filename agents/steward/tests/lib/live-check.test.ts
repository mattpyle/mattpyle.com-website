import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { FAILED, NOT_TESTED, PASSED, runLiveCheck } from '../../src/lib/live-check.js';
import { rateLimited, startStubSite, taskReply, working, type SiteScript, type StubSite } from '../helpers/public-check-site.js';

let site: StubSite | undefined;

afterEach(async () => {
  await site?.close();
  site = undefined;
});

async function check(script: SiteScript, options: { ask?: string; signed?: boolean; waitMs?: number } = {}) {
  await site?.close();
  site = await startStubSite(script);
  const lines: string[] = [];
  const code = await runLiveCheck({ origin: site.origin, signed: true, pollMs: 5, print: (line) => lines.push(line), ...options });
  return { code, out: lines.join('\n'), stub: site };
}

test('both daily steps run once, and a slow answer is waited for', async () => {
  const { code, out, stub } = await check({
    task: (read, origin) => (read < 3 ? working() : taskReply('TASK_STATE_COMPLETED', { answer: 'Every check passed.', plan: origin })),
  });
  assert.equal(code, PASSED, out);
  assert.match(out, /^consultant passed in [\d.]+ s: answered with 19 characters and the plan from its audit, task task-1$/m);
  assert.match(out, /^audit passed in [\d.]+ s: ran on the standalone path$/m);
  assert.deepEqual([stub.calls('SendStreamingMessage').length, stub.calls('GetTask').length, stub.calls('tools/call').length], [1, 3, 1]);
});

test('an answer with no plan fails, and the other step still reports', async () => {
  const { code, out } = await check({ task: () => taskReply('TASK_STATE_COMPLETED', { answer: 'It looks fine.' }) });
  assert.equal(code, FAILED);
  assert.match(out, /^consultant failed .*no plan for/m);
  assert.match(out, /^audit passed/m);
});

const auditLimited = () => ({ status: 429, body: { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'Rate limited.' } } });

test('a step refused by a limit was not tested, and a real failure beside it still counts', async () => {
  const limited = await check({ send: () => rateLimited('caller') });
  assert.equal(limited.code, NOT_TESTED);
  assert.match(limited.out, /^consultant was not tested/m);

  const both = await check({ audit: auditLimited, task: () => taskReply('TASK_STATE_FAILED', { said: 'It broke.' }) });
  assert.equal(both.code, FAILED);
  assert.match(both.out, /^audit was not tested/m);
  assert.match(both.out, /^consultant failed .*It broke\./m);
});

test('a task that never finishes fails at the wait limit', async () => {
  const { code, out } = await check({ task: working }, { waitMs: 50 });
  assert.equal(code, FAILED);
  assert.match(out, /^consultant failed .*not finished/m);
});

test('with no signing key nothing is sent', async () => {
  const { code, out, stub } = await check({}, { signed: false });
  assert.equal(code, NOT_TESTED);
  assert.match(out, /Nothing was sent/);
  assert.equal(stub.requests.length, 0);
});

test('a question of your own is sent as written, in a new session each time, and its answer is printed', async () => {
  const answer = 'Two things.\n\u001b[31mPublish llms.txt.';
  const script: SiteScript = { task: () => taskReply('TASK_STATE_COMPLETED', { answer, plan: 'https://example.com' }) };
  const ids = [];
  for (let i = 0; i < 2; i++) {
    const { code, out, stub } = await check(script, { ask: 'What should example.com fix?' });
    assert.equal(code, PASSED, out);
    assert.match(out, /^Two things\.\n\[31mPublish llms\.txt\.$/m);
    assert.match(out, /it answered, task task-1, a fast audit of https:\/\/example\.com with 0 fixes/);
    assert.equal(stub.calls('tools/call').length, 0);
    const { message } = stub.calls('SendStreamingMessage')[0].body.params as { message: { messageId: string; parts: { text: string }[] } };
    assert.equal(message.parts[0].text, 'What should example.com fix?');
    ids.push(message.messageId);
  }
  assert.notEqual(ids[0], ids[1]);
});

test("the consultant's own question is an answer to yours", async () => {
  const { code, out } = await check({ task: () => taskReply('TASK_STATE_INPUT_REQUIRED', { said: 'Which site?' }) }, { ask: 'Audit my site' });
  assert.equal(code, PASSED, out);
  assert.match(out, /^Which site\?$/m);
  assert.match(out, /it asked a question, task task-1/);
});
