import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import Anthropic from '@anthropic-ai/sdk';
import { ContextWindowOverflowError } from '@strands-agents/sdk';
import { ApplicationFailure } from '@temporalio/common';
import { ConsultantSession } from '../scripts/session.js';
import { TASK_QUEUE, caller, startHarness, workflowId, type Harness } from './helpers/env.js';

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h?.stop();
});
beforeEach(() => h.reset());

const open = (name: string) => ConsultantSession.start(h.env.client, TASK_QUEUE, workflowId(name));

const apiError = (status: number) =>
  Anthropic.APIError.generate(status, { error: { message: 'x-api-key is invalid' } }, undefined, new Headers());

const rejectedKey = () => ({ throws: apiError(401) });

const UNAVAILABLE = "Steward can't answer right now. Please try again later.";

test('a rejected key fails on the first attempt, ends the session and names no provider error', async () => {
  h.script.set([rejectedKey()]);
  const s = await open('rejected-key');
  const turn = await s.ask('Can you check my site?', caller());
  assert.equal(turn.reply, UNAVAILABLE);
  assert.equal(h.script.calls, 1);
  assert.deepEqual((await s.session()).ended, { reason: 'model:unavailable', turn: 1 });
});

test('a fault that passes is retried, and the turn is answered', async () => {
  h.script.set([{ throws: apiError(500) }, { text: 'Publish llms.txt first.' }]);
  const s = await open('passing-fault');
  const turn = await s.ask('What first?', caller());
  assert.equal(turn.reply, 'Publish llms.txt first.');
  assert.equal(h.script.calls, 2);
  assert.equal((await s.session()).ended, null);
});

test('a fault that outlasts the time limit ends the same way', async () => {
  h.script.set([{ throws: ApplicationFailure.create({ type: 'InternalServerError', message: 'down', nextRetryDelay: '11 minutes' }) }]);
  const s = await open('outlasts');
  const turn = await s.ask('What first?', caller());
  assert.equal(turn.reply, UNAVAILABLE);
  assert.equal(h.script.calls, 1);
  assert.equal((await s.session()).ended?.reason, 'model:unavailable');
});

test('a context overflow still arrives typed, so it is not retried either', async () => {
  h.script.set([{ throws: new ContextWindowOverflowError('prompt is too long') }]);
  const s = await open('overflow');
  const turn = await s.ask('What first?', caller());
  assert.equal(turn.reply, UNAVAILABLE);
  assert.equal(h.script.calls, 1);
});

test('a failure after two good turns leaves their answers, and ends the session', async () => {
  h.script.set([{ text: 'First answer.' }, { text: 'Second answer.' }, rejectedKey()]);
  const s = await open('third-turn');
  await s.ask('one', caller());
  await s.ask('two', caller());
  const third = await s.ask('three', caller());
  assert.equal(third.reply, UNAVAILABLE);
  const session = await s.session();
  assert.deepEqual(session.replies.map((r) => r.text), ['First answer.', 'Second answer.', UNAVAILABLE]);
  assert.deepEqual(session.ended, { reason: 'model:unavailable', turn: 3 });
  const fourth = await s.ask('four', caller());
  assert.equal(fourth.reply, 'This session has ended (model:unavailable). Start a new session to continue.');
  assert.equal(h.script.calls, 3);
});

test('a lifetime that runs out during the failing call still reads as unavailable', async () => {
  h.reset({ lifetimeSeconds: 1, closeGraceSeconds: 30 });
  h.script.set([{ ...rejectedKey(), delayMs: 2500 }]);
  const s = await open('lifetime-and-fault');
  const turn = await s.ask('What first?', caller());
  assert.equal(turn.reply, UNAVAILABLE);
  assert.deepEqual((await s.session()).ended, { reason: 'model:unavailable', turn: 1 });
});

test('an audit activity that fails is told to the model, and the session goes on', async () => {
  h.site.fastAudit = async () => {
    throw new Error('the endpoint is down');
  };
  h.script.set([{ tool: 'audit_site', input: { url: 'example.com' } }, { text: 'I could not audit it.' }]);
  const s = await open('tool-fault');
  const turn = await s.ask('Check example.com', caller());
  assert.equal(turn.reply, 'I could not audit it.');
  assert.equal((await s.session()).ended, null);
});

test('a cancellation during a model call is not answered as unavailable', async () => {
  h.script.set([{ text: 'Too late.', delayMs: 3000 }]);
  const s = await open('cancelled');
  await s.handle.executeUpdate('send_agent_message', { args: [{ type: 'ask', payload: { text: 'What first?' } }] });
  while (h.script.calls === 0) await new Promise((r) => setTimeout(r, 50));
  await s.handle.cancel();
  await assert.rejects(s.handle.result());
  assert.equal((await s.handle.describe()).status.name, 'CANCELLED');
  const session = await s.session();
  assert.equal(session.ended, null);
  assert.deepEqual(session.replies, []);
});
