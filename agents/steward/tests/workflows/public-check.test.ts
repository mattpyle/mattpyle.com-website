import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { WorkflowFailedError } from '@temporalio/client';
import { ApplicationFailure } from '@temporalio/common';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';

import { readConsultantTask, runPublicFastAudit, sendConsultantQuestion } from '../../src/activities/public-check.js';
import { PUBLIC_CHECK_FAILED, type PublicCheckResult } from '../../src/lib/public-check.js';
import { publicCheckWorkflow } from '../../src/workflows/public-check.js';
import {
  auditedOn,
  rateLimited,
  sentReply,
  startStubSite,
  taskReply,
  working,
  type SiteScript,
  type StubSite,
} from '../helpers/public-check-site.js';
import { bounded, skipResult, useTestEnv } from '../helpers/test-env.js';
import { workflowBundle } from '../helpers/workflow-bundle.js';

const QUEUE = 'steward-findings';

let env: TestWorkflowEnvironment;
let site: StubSite | undefined;

useTestEnv((started) => {
  env = started;
});

afterEach(async () => {
  await site?.close();
  site = undefined;
});

async function check(script: SiteScript): Promise<{ result?: PublicCheckResult; failure?: ApplicationFailure; stub: StubSite }> {
  const stub = await startStubSite(script);
  site = stub;
  const worker = await Worker.create({
    connection: env.nativeConnection,
    taskQueue: QUEUE,
    workflowBundle: await workflowBundle(),
    activities: { sendConsultantQuestion, readConsultantTask, runPublicFastAudit },
  });
  try {
    const result = await worker.runUntil(
      bounded(
        skipResult(env, env.client.workflow.start(publicCheckWorkflow, {
          taskQueue: QUEUE,
          workflowId: 'public-check',
          args: [{ origin: stub.origin }],
          workflowExecutionTimeout: '1 hour',
        })),
      ),
    );
    return { result, stub };
  } catch (err) {
    assert.ok(err instanceof WorkflowFailedError, String(err));
    assert.ok(err.cause instanceof ApplicationFailure, String(err.cause));
    assert.equal(err.cause.type, PUBLIC_CHECK_FAILED);
    return { failure: err.cause, stub };
  }
}

test('both checks pass, and the consultant is asked once, over a stream, to audit the site', async () => {
  const { result, stub } = await check({});
  assert.deepEqual(result?.checks.map((each) => each.ok), [true, true]);
  assert.equal(stub.calls('SendStreamingMessage').length, 1);
  const [sent] = stub.calls('SendStreamingMessage');
  assert.equal(sent.path, '/a2a');
  assert.match(sent.userAgent, /^steward-audit\//);
  assert.equal(sent.version, '1.0');
  const message = sent.body.params.message as { metadata: unknown; parts: { text: string }[] };
  assert.deepEqual(message.metadata, { skill: 'consult-on-a-site' });
  assert.ok(message.parts[0]!.text.includes(stub.origin));
  const [audit] = stub.calls('tools/call');
  assert.equal(audit.path, '/mcp');
  assert.deepEqual(audit.body.params.arguments, { url: stub.origin, fresh: true });
  assert.equal(audit.body.params.name, 'audit_site');
});

test("a consultant whose audit tool is broken fails the check, though it answers and the public audit works", async () => {
  const { failure, stub } = await check({
    task: () => taskReply('TASK_STATE_COMPLETED', { answer: 'My audit tool was refused, so I could not check the site.' }),
  });
  assert.match(failure?.message ?? '', /consultant: .*with no plan for http.*My audit tool was refused/);
  assert.doesNotMatch(failure?.message ?? '', /audit: /);
  assert.equal(stub.calls('GetTask').length, 1);
});

test('a stream that stops short is asked for again with the same message ID, so it starts no second session', async () => {
  const { result, stub } = await check({ send: (call) => (call === 1 ? { ...sentReply(), then: [] } : sentReply()) });
  assert.deepEqual(result?.checks.map((each) => each.ok), [true, true]);
  const ids = stub.calls('SendStreamingMessage').map((each) => (each.body.params.message as { messageId: string }).messageId);
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
  assert.ok(ids[0]!.length >= 16);
});

test('a consultant that fails is named, without a second question, and the audit still runs', async () => {
  const { failure, stub } = await check({
    task: () => taskReply('TASK_STATE_FAILED', { ended: 'model:unavailable', said: "Steward can't answer right now." }),
  });
  assert.match(failure?.message ?? '', /consultant: .*TASK_STATE_FAILED, ended model:unavailable/);
  assert.doesNotMatch(failure?.message ?? '', /audit:/);
  assert.equal(stub.calls('SendStreamingMessage').length, 1);
  assert.equal(stub.calls('GetTask').length, 1);
  assert.equal(stub.calls('tools/call').length, 1);
});

test('an audit that stays in the function fails after three tries, and the consultant still passes', async () => {
  const { failure, stub } = await check({ audit: () => auditedOn('function') });
  assert.match(failure?.message ?? '', /audit: The audit ran in the website's function/);
  assert.doesNotMatch(failure?.message ?? '', /consultant:/);
  assert.equal(stub.calls('tools/call').length, 3);
});

test('when both are broken both are named, and a limit says the consultant was not tested', async () => {
  const { failure, stub } = await check({
    send: () => rateLimited('global'),
    audit: () => ({ status: 429, body: { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'Rate limited.' } } }),
  });
  assert.match(failure?.message ?? '', /consultant: The check was refused by a limit \(scope global\), so the consultant itself was not tested\./);
  assert.match(failure?.message ?? '', /audit: audit_site was refused with HTTP 429/);
  assert.equal(stub.calls('SendStreamingMessage').length, 1);
  assert.equal(stub.calls('tools/call').length, 3);
});

test('a slow answer that arrives in time passes, and an audit from the function recovers on a retry', async () => {
  const { result, stub } = await check({
    task: (read, origin) => (read < 20 ? working() : taskReply('TASK_STATE_COMPLETED', { answer: 'Late.', plan: origin })),
    audit: (call) => auditedOn(call === 1 ? 'function' : 'standalone'),
  });
  assert.deepEqual(result?.checks.map((each) => each.ok), [true, true]);
  assert.equal(stub.calls('GetTask').length, 20);
  assert.equal(stub.calls('SendStreamingMessage').length, 1);
  assert.equal(stub.calls('tools/call').length, 2);
});

test('an answer that never arrives fails at the time limit', async () => {
  const { failure } = await check({ task: working });
  assert.match(failure?.message ?? '', /consultant: gave up at its time limit; last: .*TASK_STATE_WORKING/);
});
