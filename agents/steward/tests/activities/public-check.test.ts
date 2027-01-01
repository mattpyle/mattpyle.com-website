import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationFailure, ApplicationFailureCategory } from '@temporalio/common';
import { MockActivityEnvironment } from '@temporalio/testing';

import { readConsultantTask, runPublicFastAudit, sendConsultantQuestion } from '../../src/activities/public-check.js';
import { sentReply, startStubSite, taskReply, type SiteScript, type StubSite } from '../helpers/public-check-site.js';

let site: StubSite | undefined;

afterEach(async () => {
  await site?.close();
  site = undefined;
});

async function stubbed(script: SiteScript): Promise<string> {
  site = await startStubSite(script);
  return site.origin;
}

function failureOf(type: string, nonRetryable: boolean) {
  return (err: unknown) => {
    assert.ok(err instanceof ApplicationFailure, String(err));
    assert.equal(err.type, type, err.message);
    assert.equal(err.nonRetryable, nonRetryable, err.message);
    return true;
  };
}

const run = <T>(activity: (input: T) => Promise<unknown>, input: T) => new MockActivityEnvironment({ startToCloseTimeoutMs: 30_000 }).run(activity, input);

test('an answer from another skill is not the consultant', async () => {
  const origin = await stubbed({ send: () => sentReply('ask-about-site') });
  await assert.rejects(run(sendConsultantQuestion, { origin }), failureOf('NotTheConsultant', true));
});

test('a consultant that is unavailable is tried again', async () => {
  const origin = await stubbed({
    send: () => ({ body: { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'Steward could not be reached.' } } }),
  });
  await assert.rejects(run(sendConsultantQuestion, { origin }), failureOf('ConsultantError', false));
});

for (const [name, reply, type] of [
  ['asks a question', taskReply('TASK_STATE_INPUT_REQUIRED'), 'ConsultantAsked'],
  ['completes with no answer', taskReply('TASK_STATE_COMPLETED'), 'NoAnswer'],
  ['completes from an ended session', taskReply('TASK_STATE_COMPLETED', { answer: 'x', ended: 'closed' }), 'NoAnswer'],
  ['is canceled', taskReply('TASK_STATE_CANCELED'), 'ConsultantFailed'],
] as const) {
  test(`a task that ${name} fails at once`, async () => {
    const origin = await stubbed({ task: () => reply });
    await assert.rejects(run(readConsultantTask, { origin, taskId: 'task-1' }), failureOf(type, true));
  });
}

test('a question sent before the check asked for an audit needs no plan', async () => {
  const origin = await stubbed({ task: () => taskReply('TASK_STATE_COMPLETED', { answer: 'A personal site.' }) });
  assert.deepEqual(await run(readConsultantTask, { origin, taskId: 'task-1' }), { answerChars: 16 });
  await assert.rejects(run(readConsultantTask, { origin, taskId: 'task-1', expectsPlan: true }), failureOf('NoPlan', true));
});

test('a plan for another site does not count', async () => {
  const origin = await stubbed({
    task: () => taskReply('TASK_STATE_COMPLETED', { answer: 'Done.', plan: 'https://another.example' }),
  });
  await assert.rejects(run(readConsultantTask, { origin, taskId: 'task-1', expectsPlan: true }), failureOf('NoPlan', true));
});

test('a task still working is a benign retry', async () => {
  const origin = await stubbed({ task: () => taskReply('TASK_STATE_WORKING') });
  await assert.rejects(run(readConsultantTask, { origin, taskId: 'task-1' }), (err: unknown) => {
    failureOf('NotFinished', false)(err);
    assert.equal((err as ApplicationFailure).category, ApplicationFailureCategory.BENIGN);
    return true;
  });
});

test('a tool error from audit_site carries its text', async () => {
  const origin = await stubbed({
    audit: () => ({ body: { jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ text: 'ran out of time' }] } } }),
  });
  await assert.rejects(run(runPublicFastAudit, { origin }), /audit_site failed: ran out of time/);
});

test('a host that cannot resolve is unreachable for both checks', async () => {
  const origin = 'https://steward-check.invalid';
  await assert.rejects(run(sendConsultantQuestion, { origin }), failureOf('Unreachable', false));
  await assert.rejects(run(runPublicFastAudit, { origin }), failureOf('Unreachable', false));
});
