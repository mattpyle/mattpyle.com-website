import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { after, before, beforeEach, test } from 'node:test';
import { TASK_QUEUE, startHarness, type Harness } from './helpers/env.js';

const SITE = new URL('../../../src/lib/', import.meta.url);
const load = (name: string): Promise<any> => import(new URL(name, SITE).href);

let h: Harness;
let respond: (raw: string, context: object) => Promise<{ payload: any; outcome: string }>;
let respondOrStream: (raw: string, context: object) => Promise<any>;
let createConsultantEngine: (clientFor: () => Promise<unknown>, options?: object) => any;
let engine: any;
let sessionUuidFor: (first: object) => string;
let refunds = 0;
let limitCalls = 0;
let allow = true;
let deepLimit: () => object;

before(async () => {
  h = await startHarness();
  ({ respond, respondOrStream } = await load('a2a-responder.mjs'));
  ({ createConsultantEngine } = await load('a2a-consultant-temporal.mjs'));
  ({ sessionUuidFor } = await load('a2a-retry.mjs'));
  engine = createConsultantEngine(async () => h.env.client, { taskQueue: TASK_QUEUE });
});
after(async () => {
  await h?.stop();
});
beforeEach(() => {
  h.reset();
  limitCalls = 0;
  refunds = 0;
  allow = true;
  deepLimit = () => ({ allowed: true });
});

let counter = 0;
const context = (on = engine) => ({
  digest: {},
  newId: () => `id-${++counter}`,
  now: () => '2026-11-13T00:00:00.000Z',
  consultant: {
    checkLimit: async () => {
      limitCalls += 1;
      return allow
        ? { allowed: true }
        : { allowed: false, scope: 'caller', reason: 'this caller has used 3 consultant sessions today', retryAfterSeconds: 60, limit: 3 };
    },
    checkDeepLimit: async () => deepLimit(),
    engine: on,
    retries: {
      sessionUuidFor: (_: object, message: object) => sessionUuidFor({ secret: 's', callerHash: 'c', day: '2026-11-13', ...message }),
      mayLookUp: () => true,
      refund: async () => {
        refunds += 1;
      },
    },
  },
});

async function call(method: string, params: object, on = engine) {
  const { payload, outcome } = await respond(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), context(on));
  return { payload, outcome };
}

type Extra = { messageId?: string; taskId?: string; contextId?: string; metadata?: object; immediate?: boolean };

const send = (text: string, extra: Extra = {}, on = engine) =>
  call('SendMessage', {
    message: {
      role: 'ROLE_USER',
      messageId: extra.messageId ?? `m-${++counter}`,
      parts: [{ text }],
      ...(extra.taskId ? { taskId: extra.taskId } : {}),
      ...(extra.contextId ? { contextId: extra.contextId } : {}),
      ...(extra.metadata ? { metadata: extra.metadata } : {}),
    },
    ...(extra.immediate ? { configuration: { returnImmediately: true } } : {}),
  }, on);

async function turn(text: string, extra: Extra = {}) {
  const { payload } = await send(text, extra);
  assert.ok(payload.result?.task, JSON.stringify(payload));
  return payload.result.task;
}

async function getTask(id: string) {
  const { payload } = await call('GetTask', { id });
  return payload.result ?? payload;
}

async function settle(id: string, ms = 15_000) {
  const until = Date.now() + ms;
  for (;;) {
    const task = await getTask(id);
    const state = task.status?.state;
    if (state && state !== 'TASK_STATE_WORKING' && state !== 'TASK_STATE_SUBMITTED') return task;
    if (Date.now() > until) assert.fail(`task ${id} still ${state}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function closeSession(sessionId: string) {
  const handle = h.env.client.workflow.getHandle(sessionId);
  await handle.cancel();
  await handle.result().catch(() => {});
}

const textOf = (task: any) => task.status.message.parts[0].text as string;
const answerOf = (task: any) => task.artifacts?.[0]?.parts?.[0]?.text as string | undefined;
const SESSION = /^a2a-consultant-[0-9a-f-]{36}$/;

test('one send of plain text returns a completed task with the answer as its artifact', async () => {
  h.script.set([{ tool: 'audit_site', input: { url: 'example.com' } }, { text: '1. Publish llms.txt first.' }]);
  const task = await turn('Check example.com and tell me what to fix first');
  assert.equal(task.status.state, 'TASK_STATE_COMPLETED');
  assert.equal(task.status.message, undefined);
  assert.equal(task.artifacts[0].name, 'answer');
  assert.equal(answerOf(task), '1. Publish llms.txt first.');
  assert.match(task.contextId, SESSION);
  assert.equal(task.id, `${task.contextId}-t1`);
  assert.equal(limitCalls, 1, 'a new session is charged once');
  assert.deepEqual(h.site.calls, ['fast https://example.com']);
});

test('an audit answer carries its plan as data, in the public format, from the workflow to the caller', async () => {
  const fixes = [{ check: 'llms-txt', fix: 'Publish an llms.txt.', why: 'Agents read it first.' }];
  h.script.set([
    { tool: 'audit_site', input: { url: 'example.com' } },
    { tool: 'report_audit', input: { summary: 'One gap matters.', plans: [{ site: 'https://example.com', fixes }] } },
  ]);
  const task = await turn('Check example.com and tell me what to fix first');
  assert.equal(task.status.state, 'TASK_STATE_COMPLETED');
  assert.equal(answerOf(task), 'One gap matters.\n\n1. **Publish an llms.txt** (`llms-txt`, medium). Agents read it first.');
  const [, plan] = task.artifacts[0].parts;
  assert.equal(plan.mediaType, 'application/json');
  const { validate } = await import(new URL('../../../scripts/lib/json-schema.mjs', import.meta.url).href);
  const schema = JSON.parse(fs.readFileSync(new URL('../../../public/a2a/audit-plan.v1.json', import.meta.url), 'utf8'));
  assert.deepEqual(validate(plan.data, schema, schema), []);
  assert.equal(plan.data.schema, schema.$id);
  assert.deepEqual(plan.data.plans[0].fixes, [{ ...fixes[0], severity: 'medium', category: 'discovery' }]);
  assert.deepEqual((await getTask(task.id)).artifacts, task.artifacts);
});

test('a question: the agent asks, the caller answers on that task, and later turns are new tasks', async () => {
  h.script.set([
    { tool: 'ask_user', input: { question: 'Which site should I audit?' } },
    { tool: 'audit_site', input: { url: 'example.com' } },
    { text: 'Publish llms.txt first.' },
  ]);
  const asked = await turn('Can you check my site?');
  const context = asked.contextId as string;
  assert.equal(asked.status.state, 'TASK_STATE_INPUT_REQUIRED');
  assert.equal(asked.metadata.awaiting, 'answer');
  assert.equal(textOf(asked), 'Which site should I audit?');
  assert.equal(asked.id, `${context}-t1`);

  const answered = await turn('example.com', { taskId: asked.id });
  assert.equal(answered.id, asked.id, 'the answer finishes the task that asked');
  assert.equal(answered.status.state, 'TASK_STATE_COMPLETED');
  assert.equal(answerOf(answered), 'Publish llms.txt first.');
  assert.equal(limitCalls, 1, 'a reply on an open session is not charged');
  assert.deepEqual(h.site.calls, ['fast https://example.com']);

  h.script.set([{ text: 'Then add agents.md.' }]);
  const second = await turn('What next?', { contextId: context });
  assert.equal(second.id, `${context}-t2`, 'the second turn is a new task');
  assert.equal(second.contextId, context);
  assert.equal(answerOf(second), 'Then add agents.md.');
  assert.equal(second.metadata.turn, 2);

  const first = await getTask(asked.id);
  assert.equal(first.status.state, 'TASK_STATE_COMPLETED', 'turn 1 still answers after turn 2');
  assert.equal(answerOf(first), 'Publish llms.txt first.');
  assert.equal(first.contextId, context);

  const bare = await getTask(context);
  assert.equal(bare.id, context);
  assert.equal(answerOf(bare), 'Then add agents.md.', 'a bare session id stands for the latest turn');
  assert.equal((await call('GetTask', { id: `${context}-t3` })).payload.error.code, -32001);
});

test('a question about mattpyle.com is answered through the site-facts tool', async () => {
  h.script.set([{ tool: 'site_facts', input: { topic: 'writing' } }, { text: 'The newest post is about WebMCP.' }]);
  const task = await turn('What has Matt written lately?');
  assert.equal(task.status.state, 'TASK_STATE_COMPLETED');
  assert.equal(answerOf(task), 'The newest post is about WebMCP.');
  assert.deepEqual(h.site.calls, ['facts']);
  assert.ok(h.script.seen[1]!.includes('how-to-implement-webmcp-on-a-website'));
});

test('an approval: a deep audit waits for yes, and an unclear reply sends nothing', async () => {
  h.script.set([{ tool: 'deep_audit', input: { url: 'example.com' } }, { text: 'Deep result read.' }]);
  const waiting = await turn('Run a deep audit of example.com');
  assert.equal(waiting.status.state, 'TASK_STATE_INPUT_REQUIRED');
  assert.equal(waiting.metadata.awaiting, 'approval');
  assert.match(textOf(waiting), /deep audit of example\.com/);

  const unclear = await send('yes, but audit example.org instead', { taskId: waiting.id });
  assert.equal(unclear.payload.error.code, -32602);
  assert.deepEqual(h.site.calls, [], 'nothing started on an unclear reply');

  const done = await turn('yes', { taskId: waiting.id });
  assert.equal(done.id, waiting.id);
  assert.equal(done.status.state, 'TASK_STATE_COMPLETED');
  assert.equal(answerOf(done), 'Deep result read.');
  assert.deepEqual(h.site.calls, ['start https://example.com', 'finish']);
});

test("deep audits share the site's allowance: one session leaves the next its own, and the day's total stops the third", async () => {
  let left = 2;
  deepLimit = () => (left-- > 0 ? { allowed: true } : { allowed: false, scope: 'global', reason: 'this endpoint has run 10 deep audits today' });
  const approve = async () => {
    h.script.set([{ tool: 'deep_audit', input: { url: 'example.com' } }, { text: 'Answered.' }]);
    const waiting = await turn('Run a deep audit of example.com');
    return turn('yes', { taskId: waiting.id });
  };
  for (let session = 1; session <= 2; session += 1) assert.equal(answerOf(await approve()), 'Answered.');
  assert.equal(h.site.calls.filter((call) => call.startsWith('start')).length, 2);

  const third = await approve();
  assert.equal(third.status.state, 'TASK_STATE_COMPLETED');
  assert.equal(h.site.calls.filter((call) => call.startsWith('start')).length, 2, 'no third audit started');
  assert.ok(h.script.seen[1]!.includes('this endpoint has run 10 deep audits today'), 'the model can tell the caller why');
});

test('a "no" spends no deep audit', async () => {
  deepLimit = () => assert.fail('nothing was approved');
  h.script.set([{ tool: 'deep_audit', input: { url: 'example.com' } }, { text: 'Understood.' }]);
  const waiting = await turn('Run a deep audit of example.com');
  assert.equal(answerOf(await turn('no', { taskId: waiting.id })), 'Understood.');
});

test('a refusal: "no" declines the deep audit and starts nothing', async () => {
  h.script.set([{ tool: 'deep_audit', input: { url: 'example.com' } }, { text: 'Understood.' }]);
  const waiting = await turn('Run a deep audit of example.com');
  const done = await turn('no', { contextId: waiting.contextId });
  assert.equal(answerOf(done), 'Understood.');
  assert.deepEqual(h.site.calls, []);
});

test('an immediate return: the send answers working, and GetTask reads the turn', async () => {
  h.script.set([{ text: 'Hello.' }]);
  const task = await turn('hi', { immediate: true });
  assert.equal(task.status.state, 'TASK_STATE_WORKING');
  const done = await settle(task.id);
  assert.equal(done.status.state, 'TASK_STATE_COMPLETED');
  assert.equal(answerOf(done), 'Hello.');
});

async function stream(text: string, extra: Extra = {}) {
  const opened = await respondOrStream(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'SendStreamingMessage',
      params: { message: { role: 'ROLE_USER', messageId: `m-${++counter}`, parts: [{ text }], ...(extra.taskId ? { taskId: extra.taskId } : {}), ...(extra.contextId ? { contextId: extra.contextId } : {}) } },
    }),
    context(),
  );
  assert.ok(opened.events, JSON.stringify(opened));
  const events: any[] = [];
  for (;;) {
    const next = await opened.events.next();
    if (next.done) return { events, outcome: next.value.outcome as string };
    events.push(next.value.result ?? next.value);
  }
}
const kinds = (events: any[]) => events.map((event) => Object.keys(event)[0]);

test('a streamed turn: the task first, then the answer as an artifact and the completed status, while the model is slow', async () => {
  h.script.set([{ tool: 'audit_site', input: { url: 'example.com' } }, { text: '1. Publish llms.txt first.', delayMs: 2_000 }]);
  const started = Date.now();
  const { events, outcome } = await stream('Check example.com and tell me what to fix first');
  assert.ok(Date.now() - started >= 2_000, 'the stream stays open for the turn');
  assert.deepEqual(kinds(events), ['task', 'artifactUpdate', 'statusUpdate']);
  const task = events[0].task;
  assert.equal(task.status.state, 'TASK_STATE_WORKING');
  assert.match(task.contextId, SESSION);
  assert.equal(task.id, `${task.contextId}-t1`);
  assert.equal(events[1].artifactUpdate.taskId, task.id);
  assert.equal(events[1].artifactUpdate.artifact.name, 'answer');
  assert.equal(events[1].artifactUpdate.artifact.parts[0].text, '1. Publish llms.txt first.');
  assert.equal(events[1].artifactUpdate.lastChunk, true);
  assert.equal(events[2].statusUpdate.status.state, 'TASK_STATE_COMPLETED');
  assert.equal(events[2].statusUpdate.contextId, task.contextId);
  assert.equal(outcome, 'stream/ok/consultant-start/completed');
  const read = await getTask(task.id);
  assert.equal(read.status.state, 'TASK_STATE_COMPLETED');
  assert.equal(answerOf(read), '1. Publish llms.txt first.');
});

test('a streamed question and a streamed approval each end input-required, and the reply streams to completed', async () => {
  h.script.set([
    { tool: 'ask_user', input: { question: 'Which site should I audit?' } },
    { tool: 'deep_audit', input: { url: 'example.com' } },
    { text: 'The deep audit is read.' },
  ]);
  const asked = await stream('Can you check my site?');
  assert.deepEqual(kinds(asked.events), ['task', 'statusUpdate']);
  const question = asked.events[1].statusUpdate;
  assert.equal(question.status.state, 'TASK_STATE_INPUT_REQUIRED');
  assert.equal(question.metadata.awaiting, 'answer');
  assert.equal(question.status.message.parts[0].text, 'Which site should I audit?');

  const approval = await stream('example.com, the deep tier', { taskId: question.taskId });
  assert.deepEqual(kinds(approval.events), ['task', 'statusUpdate']);
  assert.equal(approval.events[1].statusUpdate.status.state, 'TASK_STATE_INPUT_REQUIRED');
  assert.equal(approval.events[1].statusUpdate.metadata.awaiting, 'approval');
  assert.equal(approval.events[1].statusUpdate.taskId, question.taskId, 'the same turn');

  const done = await stream('yes', { taskId: question.taskId });
  assert.deepEqual(kinds(done.events), ['task', 'artifactUpdate', 'statusUpdate']);
  assert.equal(done.events[2].statusUpdate.status.state, 'TASK_STATE_COMPLETED');
  assert.equal(done.events[1].artifactUpdate.artifact.parts[0].text, 'The deep audit is read.');
  assert.equal(limitCalls, 1, 'one session, charged once');
});

test('a stream writes no more into the history than a waiting send: no Update while it reads', async () => {
  const updatesIn = async (workflowId: string) => {
    const history = await h.env.client.workflow.getHandle(workflowId).fetchHistory();
    return (history.events ?? []).filter((event: any) => event.workflowExecutionUpdateAcceptedEventAttributes).length;
  };
  h.script.set([{ text: 'Hello.', delayMs: 2_500 }]);
  const streamed = await stream('hi');
  assert.equal(streamed.events.at(-1).statusUpdate.status.state, 'TASK_STATE_COMPLETED');
  h.script.set([{ text: 'Hello.', delayMs: 2_500 }]);
  const waited = await turn('hi');
  assert.equal(waited.status.state, 'TASK_STATE_COMPLETED');
  const streamedUpdates = await updatesIn(streamed.events[0].task.contextId);
  assert.equal(streamedUpdates, 0, 'the first message travels with the start');
  assert.equal(streamedUpdates, await updatesIn(waited.contextId));
});

test('a finished task refuses a cancel and a message, its conversation goes on, and a closed session keeps the answer', async () => {
  h.script.set([{ text: 'Hello.' }]);
  const task = await turn('hi');
  const cancel = await call('CancelTask', { id: task.id });
  assert.equal(cancel.payload.error.code, -32002);
  const named = await send('more', { taskId: task.id });
  assert.equal(named.payload.error.code, -32004);
  assert.ok(named.payload.error.message.includes(task.contextId));
  h.script.set([{ text: 'Still here.' }]);
  assert.equal(answerOf(await turn('more', { contextId: task.contextId })), 'Still here.');

  await closeSession(task.contextId);
  const read = await getTask(task.id);
  assert.equal(read.metadata.session, 'closed');
  assert.equal(read.status.state, 'TASK_STATE_COMPLETED', 'a finished task does not change state');
  assert.equal(answerOf(read), 'Hello.');

  const late = await send('still there?', { contextId: task.contextId });
  assert.equal(late.payload.error.code, -32004);
  assert.match(late.payload.error.message, /no context id and no task id/);
});

test('a cancel on an open turn reads canceled, then and afterwards', async () => {
  h.script.set([{ tool: 'ask_user', input: { question: 'Which site?' } }, { text: 'unused' }]);
  const asked = await turn('Check my site');
  assert.equal(asked.status.state, 'TASK_STATE_INPUT_REQUIRED');
  const { payload } = await call('CancelTask', { id: asked.id });
  assert.equal(payload.result.status.state, 'TASK_STATE_CANCELED');

  const until = Date.now() + 10_000;
  let read = await getTask(asked.id);
  while (read.status.state !== 'TASK_STATE_CANCELED' && Date.now() < until) read = await getTask(asked.id);
  assert.equal(read.status.state, 'TASK_STATE_CANCELED');
  assert.equal(read.metadata.session, 'closed');
});

test('a cap: the turn completes, the task names the cap, and the session takes no more messages', async () => {
  h.reset({ turns: 1, closeGraceSeconds: 30 });
  h.script.set([{ text: 'Only answer.' }]);
  const done = await turn('one question');
  assert.equal(done.status.state, 'TASK_STATE_COMPLETED');
  assert.equal(done.metadata.ended, 'cap:turns');
  assert.equal(done.metadata.session, 'closed');
  assert.equal(answerOf(done), 'Only answer.');

  const callsBefore = h.script.calls;
  const refused = await send('another', { contextId: done.contextId });
  assert.equal(refused.payload.error.code, -32004);
  assert.equal(h.script.calls, callsBefore, 'no model call after the cap');
});

test('a refused start costs no workflow and no model call', async () => {
  allow = false;
  const before = h.script.calls;
  const { payload, outcome } = await send('Can you check my site?');
  assert.equal(payload.error.code, -32000);
  assert.equal(outcome, 'rate-limited/session/caller');
  assert.match(payload.error.message, /https:\/\/www\.mattpyle\.com\/mcp/);
  assert.equal(h.script.calls, before);
});

test('a foreign id is refused as not found, whatever kind of id it is', async () => {
  await h.env.client.workflow.start('SomethingElse', {
    workflowId: 'a2a-consultant-00000000-0000-4000-8000-0000000000aa',
    taskQueue: 'nobody-polls-this',
  });
  for (const id of [
    'a2a-consultant-00000000-0000-4000-8000-0000000000aa',
    'a2a-consultant-00000000-0000-4000-8000-0000000000aa-t1',
    'a2a-consultant-00000000-0000-4000-8000-0000000000bb',
    'a2a-consultant-not-a-uuid',
    'consultant-test-x',
  ]) {
    const read = await call('GetTask', { id });
    assert.equal(read.payload.error?.code, -32001, id);
    const reply = await send('hello', { taskId: id });
    assert.equal(reply.payload.error?.code, -32001, `SendMessage to ${id}`);
  }
  const audit = await call('CancelTask', { id: 'steward-audit-example.com-deep-1a2b3c4d' });
  assert.equal(audit.payload.error.code, -32002);
  assert.equal(limitCalls, 0, 'a refused id starts no session');
});

test('a caller looping GetTask on a finished turn leaves the history unchanged', async () => {
  h.script.set([{ text: 'Idle now.' }]);
  const task = await turn('hi');
  const handle = h.env.client.workflow.getHandle(task.contextId);
  const before = (await handle.describe()).historyLength;
  for (let i = 0; i < 25; i++) assert.equal((await getTask(task.id)).status.state, 'TASK_STATE_COMPLETED');
  const afterLength = (await handle.describe()).historyLength;
  assert.equal(afterLength, before, 'GetTask wrote nothing into history');
});

test('the session is started with an execution timeout and its first message', async () => {
  h.script.set([{ text: 'Hi.' }]);
  const task = await turn('hi');
  const history = await h.env.client.workflow.getHandle(task.contextId).fetchHistory();
  const started = history.events?.[0]?.workflowExecutionStartedEventAttributes;
  assert.equal(Number(started?.workflowExecutionTimeout?.seconds), 3 * 60 * 60);
  const input = JSON.parse(Buffer.from(started!.input!.payloads![0]!.data!).toString('utf8'));
  assert.deepEqual(input, { initial_message: { type: 'ask', payload: { text: 'hi' } } });
});

const FIRST = '5b0f1f0e-3a52-4c56-9d1b-0c6a5a4d2f11';
const SECOND = '9c1d2e3f-3a52-4c56-9d1b-0c6a5a4d2f12';

test('a first message sent twice is one session and one model call, while it runs and after the session closes', async () => {
  h.script.set([{ text: 'Hello.', delayMs: 1_000 }]);
  const before = h.script.calls;
  const [one, two] = await Promise.all([turn('hi, sent twice', { messageId: FIRST }), turn('hi, sent twice', { messageId: FIRST })]);
  assert.equal(one.id, two.id);
  assert.equal(answerOf(two), 'Hello.');
  assert.equal(refunds, 1);
  await closeSession(one.contextId);
  allow = false;
  const late = await turn('hi, sent twice', { messageId: FIRST });
  assert.equal(late.id, one.id);
  assert.equal(answerOf(late), 'Hello.');
  assert.equal(h.script.calls, before + 1);
});

const callersOwnId = () => randomUUID().replaceAll('-', '');

test("a caller's own context id holds one conversation, and comes back unchanged on every reply", async () => {
  const contextId = callersOwnId();
  h.script.set([{ text: 'One.' }]);
  const one = await turn('hi', { contextId });
  assert.equal(one.contextId, contextId);
  assert.match(one.metadata.workflowId, SESSION);
  h.script.set([{ tool: 'ask_user', input: { question: 'Which site?' } }, { text: 'Two.' }]);
  const asked = await turn('What next?', { contextId });
  assert.equal(asked.metadata.workflowId, one.metadata.workflowId, 'the same conversation');
  assert.equal(asked.status.message.contextId, contextId);
  const answered = await turn('example.com', { taskId: asked.id });
  assert.equal(answerOf(answered), 'Two.');
  for (const task of [answered, await getTask(one.id), await getTask(asked.id)]) assert.equal(task.contextId, contextId);
  assert.equal(limitCalls, 1, 'one new session is charged');

  h.script.set([{ tool: 'ask_user', input: { question: 'Which page?' } }, { text: 'unused' }]);
  const open = await turn('And then?', { contextId });
  const canceled = await call('CancelTask', { id: open.id });
  assert.equal(canceled.payload.result.contextId, contextId);
  await h.env.client.workflow.getHandle(one.metadata.workflowId).result().catch(() => {});
  const late = await send('still there?', { contextId });
  assert.equal(late.payload.error.code, -32004);
});

test("a stream names the caller's own context id on every event", async () => {
  const contextId = callersOwnId();
  h.script.set([{ text: 'Hello.' }]);
  const { events } = await stream('hi', { contextId });
  const named = events.map((event: any) => (event.task ?? event.artifactUpdate ?? event.statusUpdate).contextId);
  assert.deepEqual(named, [contextId, contextId, contextId]);
});

test('two first messages at once under one context id: the same one is one turn, and a different one is never answered as if it were the first', async () => {
  const before = h.script.calls;
  h.script.set([{ text: 'Hello.', delayMs: 1_000 }]);
  const same = { contextId: callersOwnId(), messageId: FIRST };
  const [one, two] = await Promise.all([turn('hi', same), turn('hi', same)]);
  assert.equal(one.id, two.id);
  assert.equal(h.script.calls, before + 1);
  assert.equal((await turn('hi', same)).id, one.id, 'and again once it is answered');
  assert.equal(h.script.calls, before + 1);

  h.script.set([{ text: 'Hello.', delayMs: 1_000 }]);
  const contextId = callersOwnId();
  const replies = await Promise.all([send('hi', { contextId }), send('a different question', { contextId })]);
  const first = replies.find(({ outcome }) => outcome.startsWith('ok/consultant-start'));
  const second = replies.find((reply) => reply !== first);
  assert.equal(answerOf(first!.payload.result.task), 'Hello.');
  if (second!.outcome === 'task-busy') assert.equal(second!.payload.error.code, -32004);
  else assert.equal(second!.payload.result.task.metadata.turn, 2);
});

test('a short message id is no retry: the same words again are a second turn', async () => {
  const contextId = callersOwnId();
  h.script.set([{ text: 'One.' }]);
  const one = await turn('hi', { contextId, messageId: '1' });
  h.script.set([{ text: 'Two.' }]);
  const two = await turn('hi', { contextId, messageId: '1' });
  assert.notEqual(two.id, one.id);
  assert.equal(answerOf(two), 'Two.');
});

test('a follow-up sent twice is one turn, while it runs, after it ends, and after a later turn', async () => {
  h.script.set([{ text: 'One.' }]);
  const { contextId } = await turn('hi');
  h.script.set([{ text: 'Two.', delayMs: 1_500 }]);
  const second = { contextId, messageId: SECOND };
  const running = await turn('What next?', { ...second, immediate: true });
  const during = await turn('What next?', second);
  assert.equal(during.id, running.id);
  assert.equal(answerOf(during), 'Two.');
  h.script.set([{ text: 'Three.' }]);
  const third = await turn('And then?', { contextId });
  assert.equal(third.id, `${contextId}-t3`);
  const late = await turn('What next?', second);
  assert.equal(late.id, `${contextId}-t2`);
  assert.equal(answerOf(late), 'Two.');
});

test('a repeated answer to a question does not become the next message', async () => {
  h.script.set([{ tool: 'ask_user', input: { question: 'Which site?' } }, { text: 'Noted.' }]);
  const asked = await turn('Check my site');
  const answer = { taskId: asked.id, messageId: SECOND };
  assert.equal(answerOf(await turn('example.com', answer)), 'Noted.');
  const again = await turn('example.com', answer);
  assert.equal(again.id, asked.id);
  assert.equal(answerOf(again), 'Noted.');
  assert.equal((await call('GetTask', { id: `${asked.contextId}-t2` })).payload.error.code, -32001);
});

test('with no worker the first message is kept, and it is answered when a worker starts', async () => {
  const queue = 'consultant-late';
  const late = createConsultantEngine(async () => h.env.client, { taskQueue: queue });
  const sent = await send('hi', { immediate: true }, late);
  const task = sent.payload.result.task;
  const waiting = await getTask(task.id);
  assert.equal(waiting.status.state, 'TASK_STATE_SUBMITTED');
  const dropped = (await send('drop this', { immediate: true }, late)).payload.result.task;
  assert.equal((await call('CancelTask', { id: dropped.id })).payload.result.status.state, 'TASK_STATE_CANCELED');
  assert.equal((await getTask(dropped.id)).status.state, 'TASK_STATE_CANCELED', 'canceled before any worker saw it');

  h.script.set([{ text: 'Late, but here.' }]);
  const before = h.script.calls;
  const stop = await h.poll(queue);
  try {
    assert.equal(answerOf(await settle(task.id)), 'Late, but here.');
    await h.env.client.workflow.getHandle(dropped.contextId).result().catch(() => {});
    assert.equal((await getTask(dropped.id)).status.state, 'TASK_STATE_CANCELED');
    assert.equal(h.script.calls, before + 1, 'the canceled message costs no model call');
  } finally {
    await stop();
  }
});

test('a cancel in mid-turn stops the turn: no later model call, and earlier answers stay', async () => {
  h.script.set([{ text: 'One.' }]);
  const { contextId, id } = await turn('hi');
  h.script.set([{ tool: 'audit_site', input: { url: 'example.com' }, delayMs: 1_500 }, { text: 'unused' }]);
  const running = await turn('Check example.com', { contextId, immediate: true });
  await new Promise((r) => setTimeout(r, 500));
  const before = h.script.calls;
  const { payload } = await call('CancelTask', { id: running.id });
  assert.equal(payload.result.status.state, 'TASK_STATE_CANCELED');
  assert.equal((await getTask(running.id)).status.state, 'TASK_STATE_CANCELED');
  await new Promise((r) => setTimeout(r, 2_500));
  assert.equal(h.script.calls, before);
  assert.deepEqual(h.site.calls, []);
  assert.equal((await getTask(running.id)).status.state, 'TASK_STATE_CANCELED');
  assert.equal(answerOf(await getTask(id)), 'One.');
});

test('a turn still running at the lifetime cap reads working, then failed once the session closes', async () => {
  h.reset({ lifetimeSeconds: 1, closeGraceSeconds: 2 });
  h.script.set([{ text: 'Too late.', delayMs: 6_000 }]);
  const running = await turn('hi', { immediate: true });
  await new Promise((r) => setTimeout(r, 2_000));
  assert.equal((await getTask(running.id)).status.state, 'TASK_STATE_WORKING');
  const ended = await settle(running.id);
  assert.equal(ended.status.state, 'TASK_STATE_FAILED');
  assert.equal(ended.metadata.ended, 'cap:lifetime');
});
