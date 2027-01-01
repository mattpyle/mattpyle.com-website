import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { ConsultantSession } from '../scripts/session.js';
import { TASK_QUEUE, caller, startHarness, workflowId, type Harness } from './helpers/env.js';
import { MARKER, hostileReport } from './helpers/reports.js';
import { DEFAULT_CAPS } from '../src/caps.js';
import { AGENT_NAME } from '../src/names.js';

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h?.stop();
});
beforeEach(() => h.reset());

const open = (name: string) => ConsultantSession.start(h.env.client, TASK_QUEUE, workflowId(name));

async function eventually(check: () => Promise<boolean>, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail('condition not met in time');
}

test('the model asks which site, audits it, and answers', async () => {
  h.script.set([
    { tool: 'ask_user', input: { question: 'Which site should I audit?' } },
    { tool: 'audit_site', input: { url: 'example.com' } },
    { text: 'Publish llms.txt first.' },
  ]);
  const s = await open('ask');
  const turn = await s.ask('Can you check my site?', caller('example.com'));
  assert.deepEqual(turn.questions, ['Which site should I audit?']);
  assert.equal(turn.reply, 'Publish llms.txt first.');
  assert.deepEqual(h.site.calls, ['fast https://example.com']);
  const counts = await s.session();
  assert.equal(counts.turns, 1);
  assert.equal(counts.ended, null);
});

test('a session past 40 messages still sends the model its first one', async () => {
  const turn = [
    ...Array.from({ length: DEFAULT_CAPS.toolCallsPerTurn }, () => ({ tool: 'site_facts', input: { topic: 'writing' } })),
    { text: 'Done.' },
  ];
  const questions = ['the-first-question', 'second', 'third', 'fourth', 'fifth'];
  h.script.set(questions.flatMap(() => turn));
  const s = await open('long');
  for (const question of questions) await s.ask(question, caller());
  const sent = JSON.parse(h.script.seen.at(-1)!) as unknown[];
  assert.ok(sent.length > 40, `the last call sent ${sent.length} messages`);
  assert.ok(JSON.stringify(sent[0]).includes('the-first-question'));
});

const auditStep = { tool: 'audit_site', input: { url: 'example.com' } };
const reportStep = (...checks: string[]) => ({
  tool: 'report_audit',
  input: { summary: 'Two gaps.', plans: [{ site: 'https://example.com', fixes: checks.map((check) => ({ check, fix: `Fix ${check}.`, why: 'Agents need it.' })) }] },
});

test('a reported audit ends the turn with no further model call, and its plan stays on that turn', async () => {
  h.script.set([auditStep, reportStep('llms-txt')]);
  const s = await open('report');
  const turn = await s.ask('Check example.com', caller());
  assert.equal(h.script.calls, 2);
  assert.equal(turn.reply, 'Two gaps.\n\n1. **Fix llms-txt** (`llms-txt`, medium). Agents need it.');
  h.script.set([{ text: 'Because agents read it first.' }]);
  assert.equal((await s.ask('Why?', caller())).reply, 'Because agents read it first.');
  const { replies, ended } = await s.session();
  assert.deepEqual(replies.map((reply) => reply.plans?.[0]?.fixes.map((fix) => fix.check)), [['llms-txt'], undefined]);
  assert.equal(ended, null);
});

test('a refused report names the failed checks, and the model answers again', async () => {
  h.script.set([auditStep, reportStep('made-up'), { text: 'Publish llms.txt first.' }]);
  const s = await open('refused');
  const turn = await s.ask('Check example.com', caller());
  assert.equal(turn.reply, 'Publish llms.txt first.');
  assert.ok(h.script.seen[2]!.includes('no_failed_check_named') && h.script.seen[2]!.includes('markdown-negotiation'));
  assert.equal((await s.session()).replies[0]!.plans, undefined);
});

test('a report sent beside an audit is refused, because that audit may be unfinished', async () => {
  h.script.set([{ tools: [auditStep, reportStep('llms-txt')] }, reportStep('llms-txt')]);
  const s = await open('beside');
  const turn = await s.ask('Check example.com', caller());
  assert.ok(h.script.seen[1]!.includes('call_it_alone'));
  assert.match(turn.reply, /^Two gaps\./);
});

test('a report fits after as many tool calls as a turn may make', async () => {
  h.script.set([...Array.from({ length: DEFAULT_CAPS.toolCallsPerTurn }, () => auditStep), reportStep('llms-txt')]);
  const s = await open('full');
  assert.match((await s.ask('Check it again and again', caller())).reply, /^Two gaps\./);
  assert.equal((await s.session()).ended, null);
});

test('a report that crosses the token cap keeps its answer and its plan, and ends the session', async () => {
  h.reset({ tokens: 300, closeGraceSeconds: 30 });
  h.script.set([auditStep, { ...reportStep('llms-txt'), usage: { inputTokens: 500, outputTokens: 20 } }]);
  const s = await open('report-tokens');
  assert.match((await s.ask('Check example.com', caller())).reply, /^Two gaps\./);
  const { replies, ended } = await s.session();
  assert.equal(ended?.reason, 'cap:tokens');
  assert.equal(replies[0]!.plans?.length, 1);
});

test('a model that answers without a tool makes no site call', async () => {
  h.script.set([{ text: 'llms.txt lists your pages for agents.' }]);
  const s = await open('notool');
  const turn = await s.ask('What does llms.txt do?', caller());
  assert.equal(turn.reply, 'llms.txt lists your pages for agents.');
  assert.deepEqual(h.site.calls, []);
});

test('a question about mattpyle.com is answered from the site-facts tool', async () => {
  h.script.set([{ tool: 'site_facts', input: { topic: 'writing' } }, { text: 'The newest post is about WebMCP.' }]);
  const s = await open('facts');
  const turn = await s.ask('What has Matt written lately?', caller());
  assert.equal(turn.reply, 'The newest post is about WebMCP.');
  assert.deepEqual(h.site.calls, ['facts']);
  assert.ok(h.script.seen[1]!.includes('how-to-implement-webmcp-on-a-website'), 'the published entry reached the model');
  assert.ok(!h.script.seen[1]!.includes('a field the projection does not name'));

  h.site.facts = { ok: false, reason: 'error' };
  h.script.set([{ tool: 'site_facts', input: { topic: 'overview' } }, { text: 'I could not read the site just now.' }]);
  const second = await s.ask('Who is Matt?', caller());
  assert.equal(second.reply, 'I could not read the site just now.');
  assert.ok(h.script.seen[1]!.includes('refused'));
});

test('every turn\'s answer is kept, oldest first', async () => {
  h.script.set([{ text: 'One.' }, { text: 'Two.' }]);
  const s = await open('replies');
  await s.ask('first', caller());
  await s.ask('second', caller());
  const counts = await s.session();
  assert.deepEqual(counts.replies, [{ turn: 1, text: 'One.' }, { turn: 2, text: 'Two.' }]);
  assert.deepEqual(counts.lastReply, { turn: 2, text: 'Two.' });
});

test('a turn still open when the session is closed keeps no answer', async () => {
  h.script.set([{ tool: 'ask_user', input: { question: 'Which site?' } }, { text: 'Said after the close.' }]);
  const s = await open('closed');
  await s.handle.executeUpdate('send_agent_message', { args: [{ type: 'ask', payload: { text: 'Check my site' } }] });
  await eventually(async () => (await s.status()).pending_callbacks.length === 1);
  await s.handle.signal('close');
  await eventually(async () => (await s.handle.describe()).status.name === 'COMPLETED');
  const counts = await s.session();
  assert.equal(counts.turns, 1);
  assert.deepEqual(counts.replies, []);
  assert.equal(counts.lastReply, null);
});

test('no string from the audited site reaches the model', async () => {
  h.site.fast = { ok: true, data: hostileReport() };
  h.script.set([{ tool: 'audit_site', input: { url: 'example.com' } }, { text: 'Done.' }]);
  const s = await open('inject');
  await s.ask('Audit example.com', caller());
  assert.equal(h.script.calls, 2);
  const secondCall = h.script.seen[1]!;
  assert.ok(secondCall.includes('llms-txt'), 'the projected checks reached the model');
  assert.ok(!secondCall.includes(MARKER), 'no injected text reached the model');
});

test('a deep audit waits for the caller, and runs once approved', async () => {
  h.script.set([{ tool: 'deep_audit', input: { url: 'example.com' } }, { text: 'Deep result read.' }]);
  const s = await open('deep');
  const turn = await s.ask('Run a deep audit of example.com', caller('example.com', true));
  assert.deepEqual(turn.approvals, ['deep_audit']);
  assert.deepEqual(h.site.calls, ['start https://example.com', 'finish']);
  assert.ok(h.script.seen[1]!.includes('"tier":"deep"') || h.script.seen[1]!.includes('\\"tier\\":\\"deep\\"'));
});

const STARTER_POLICIES = {
  dangerously_skip_all_approvals: { dangerously_skip_all_approvals: true },
  'auto_approve_tools naming deep_audit': { auto_approve_tools: ['deep_audit'] },
};

for (const [name, approval_policy] of Object.entries(STARTER_POLICIES)) {
  test(`a deep audit waits for the caller when the starter sets ${name}`, async () => {
    h.script.set([{ tool: 'deep_audit', input: { url: 'example.com' } }, { text: 'Deep result read.' }]);
    const handle = await h.env.client.workflow.start(AGENT_NAME, {
      workflowId: workflowId('policy'),
      taskQueue: TASK_QUEUE,
      args: [{ approval_policy }],
    });
    const callsAtApproval: string[][] = [];
    const turn = await new ConsultantSession(handle).ask('Run a deep audit of example.com', {
      answer: () => 'example.com',
      approve: () => {
        callsAtApproval.push([...h.site.calls]);
        return true;
      },
    });
    assert.deepEqual(turn.approvals, ['deep_audit']);
    assert.deepEqual(callsAtApproval, [[]], 'the site saw no call before the approval');
    assert.deepEqual(h.site.calls, ['start https://example.com', 'finish'], 'the audit ran once after it');
  });
}

test('a declined deep audit starts nothing', async () => {
  h.script.set([{ tool: 'deep_audit', input: { url: 'example.com' } }, { text: 'Understood.' }]);
  const s = await open('decline');
  const turn = await s.ask('Run a deep audit of example.com', caller('example.com', false));
  assert.deepEqual(turn.approvals, ['deep_audit']);
  assert.deepEqual(h.site.calls, []);
});

test('a deep-audit start that is retried names the same audit', async () => {
  const real = h.activities.consultantStartDeepAudit;
  let attempts = 0;
  h.activities.consultantStartDeepAudit = async (input) => {
    attempts += 1;
    const result = await real(input);
    if (attempts === 1) throw new Error('the worker died after the start');
    return result;
  };
  h.script.set([{ tool: 'deep_audit', input: { url: 'example.com' } }, { text: 'Read it.' }]);
  const s = await open('deepretry');
  await s.ask('Run a deep audit of example.com', caller('example.com', true));
  assert.equal(h.site.deepKeys.length, 2, 'the start ran twice');
  assert.match(h.site.deepKeys[0]!, /^[0-9a-f]{64}$/);
  assert.equal(h.site.deepKeys[1], h.site.deepKeys[0]);
  assert.ok(h.site.calls.includes('finish'));
});

test('a deep audit that fails is told to the model, and the session goes on', async () => {
  h.site.deep = { outcome: 'failed', cause: new Error('a-private-detail') };
  h.script.set([{ tool: 'deep_audit', input: { url: 'example.com' } }, { text: 'It did not finish.' }]);
  const s = await open('deepfails');
  const turn = await s.ask('Run a deep audit of example.com', caller('example.com', true));
  assert.equal(turn.reply, 'It did not finish.');
  assert.ok(h.script.seen[1]!.includes('deep_audit_failed'));
  assert.ok(!h.script.seen[1]!.includes('a-private-detail'));
  assert.equal((await s.session()).ended, null);
});

test('a worker asked to stop during a model call finishes that call', async () => {
  const queue = 'consultant-shutdown';
  const stop = await h.poll(queue);
  h.script.set([{ text: 'Written during the deploy.', delayMs: 3_000 }]);
  const s = await ConsultantSession.start(h.env.client, queue, workflowId('shutdown'), 'hi');
  await eventually(async () => h.script.calls === 1);
  await stop();
  const stopNext = await h.poll(queue);
  await eventually(async () => (await s.session()).lastReply?.text === 'Written during the deploy.');
  assert.equal(h.script.calls, 1, 'the model was asked once');
  await s.handle.terminate();
  await stopNext();
});

test('a second deep audit in one session is refused by the cap', async () => {
  h.script.set([
    { tool: 'deep_audit', input: { url: 'example.com' } },
    { tool: 'deep_audit', input: { url: 'example.org' } },
    { text: 'One was enough.' },
  ]);
  const s = await open('deepcap');
  await s.ask('Deep audit both sites', caller('x', true));
  assert.equal(h.site.calls.filter((c) => c.startsWith('start')).length, 1);
  assert.ok(h.script.seen[2]!.includes('cap:deep_audits'));
});

test('a session at its cap of fast audits is refused, and the next session still gets its audits', async () => {
  h.reset({ fastAudits: 2 });
  h.script.set([auditStep, auditStep, auditStep, { text: 'That is all I may audit.' }]);
  const greedy = await open('fastcap');
  const turn = await greedy.ask('Audit it three times', caller());
  assert.equal(h.site.calls.length, 2);
  assert.ok(h.script.seen[3]!.includes('cap:fast_audits'));
  assert.equal(turn.reply, 'That is all I may audit.');
  assert.equal((await greedy.session()).ended, null, 'the session may still answer');

  h.script.set([auditStep, reportStep('llms-txt')]);
  const next = await open('fastcap-next');
  assert.match((await next.ask('Check example.com', caller())).reply, /^Two gaps\./);
  assert.equal(h.site.calls.length, 3);
});

test('an audit that no worker took goes through the public tool, and one that failed is not run again', async () => {
  h.site.direct = { outcome: 'never-started', cause: new Error('no worker') };
  h.script.set([auditStep, reportStep('llms-txt')]);
  const fallback = await open('fallback');
  assert.match((await fallback.ask('Check example.com', caller())).reply, /^Two gaps\./);
  assert.deepEqual(h.site.calls, ['fast https://example.com', 'public https://example.com']);

  h.site.calls = [];
  h.site.direct = { outcome: 'failed', cause: new Error(MARKER) };
  h.script.set([auditStep, { tool: 'report_audit', input: { summary: 'The audit did not finish.', plans: [] } }]);
  const failed = await open('failed');
  await failed.ask('Check example.com', caller());
  assert.deepEqual((await failed.session()).replies[0]!.plans ?? [], [], 'no plan: the daily check reads that as no audit');
  assert.deepEqual(h.site.calls, ['fast https://example.com']);
  assert.match(h.script.seen[1]!, /refused/);
  assert.ok(!h.script.seen[1]!.includes(MARKER));
});

test('the turn cap ends the session with a reason the caller can read', async () => {
  h.reset({ turns: 2, closeGraceSeconds: 1 });
  h.script.set([{ text: 'One.' }, { text: 'Two.' }]);
  const s = await open('turns');
  await s.ask('first', caller());
  assert.equal((await s.session()).ended, null);
  const second = await s.ask('second', caller());
  assert.equal(second.reply, 'Two.');
  assert.deepEqual((await s.session()).ended, { reason: 'cap:turns', turn: 2 });
  await eventually(async () => (await s.status()).close_reason === 'requested');
});

test('the tool-call cap stops a turn and ends the session', async () => {
  h.reset({ toolCallsPerTurn: 2, closeGraceSeconds: 1 });
  h.script.set(Array.from({ length: 10 }, () => ({ tool: 'audit_site', input: { url: 'example.com' } })));
  const s = await open('toolcalls');
  await s.ask('Audit forever', caller());
  assert.equal(h.script.calls, 3, 'the model got toolCallsPerTurn + 1 calls');
  assert.equal(h.site.calls.length, 2, 'the third tool call was refused');
  assert.equal((await s.session()).ended?.reason, 'cap:tool_calls');
});

test('the token cap ends the session', async () => {
  h.reset({ tokens: 200, closeGraceSeconds: 1 });
  h.script.set([{ text: 'Long answer.', usage: { inputTokens: 150, outputTokens: 60 } }]);
  const s = await open('tokens');
  await s.ask('Tell me everything', caller());
  const counts = await s.session();
  assert.equal(counts.totalTokens, 210);
  assert.equal(counts.ended?.reason, 'cap:tokens');
});

test('the lifetime cap closes an idle session', async () => {
  h.reset({ lifetimeSeconds: 2, closeGraceSeconds: 1 });
  h.script.set([{ text: 'Hello.' }]);
  const s = await open('lifetime');
  await s.ask('hi', caller());
  await eventually(async () => (await s.session()).ended?.reason === 'cap:lifetime');
  await eventually(async () => (await s.status()).close_reason === 'requested');
});

test('usage is counted once per model call across turns', async () => {
  h.script.set([{ text: 'One.' }, { text: 'Two.' }]);
  const s = await open('usage');
  await s.ask('first', caller());
  await s.ask('second', caller());
  const counts = await s.session();
  assert.equal(counts.totalTokens, 240, 'two calls of 120 tokens, not a running total added twice');
  assert.equal(counts.outputTokens, 40);
});

test('an answer that hits the output limit is rolled back, and the next turn works', async () => {
  h.script.set([
    { text: 'A very long answer that never ends', stopReason: 'maxTokens' },
    { text: 'Short answer.' },
  ]);
  const s = await open('maxtokens');
  const first = await s.ask('Write me a novel', caller());
  assert.match(first.reply, /ran past its length limit/);
  const second = await s.ask('Just one line, then', caller());
  assert.equal(second.reply, 'Short answer.');
  assert.ok(!h.script.seen[1]!.includes('never ends'), 'the half-written answer was rolled back');
  const counts = await s.session();
  assert.equal(counts.unmeteredTokens, DEFAULT_CAPS.maxOutputTokens);
  assert.equal(counts.ended, null);
});

test('consultant_session carries the latest answer, and a cap does not overwrite it', async () => {
  h.reset({ turns: 2, closeGraceSeconds: 5 });
  h.script.set([{ text: 'One.' }, { text: 'Two.' }]);
  const s = await open('lastreply');
  assert.equal((await s.session()).lastReply, null);
  await s.ask('first', caller());
  assert.deepEqual((await s.session()).lastReply, { turn: 1, text: 'One.' });
  await s.ask('second', caller());
  assert.deepEqual((await s.session()).lastReply, { turn: 2, text: 'Two.' });
  const ended = await s.ask('third', caller());
  assert.match(ended.reply, /This session has ended \(cap:turns\)/);
  assert.deepEqual((await s.session()).lastReply, { turn: 2, text: 'Two.' });
});
