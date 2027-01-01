import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationFailure } from '@temporalio/common';
import { MockActivityEnvironment } from '@temporalio/testing';
import { auditRenderedPage } from '../../src/activities/agent-audit.js';
import { BLOCKED_TARGET } from '../../src/lib/agent-audit/deep-contract.js';

test('a page at a private address is refused with the failure type the workflow reads, and is not retried', async () => {
  const env = new MockActivityEnvironment();
  await assert.rejects(env.run(auditRenderedPage, { url: 'http://127.0.0.1/', timeoutMs: 1_000 }), (err: unknown) => {
    assert.ok(err instanceof ApplicationFailure, String(err));
    assert.equal(err.type, BLOCKED_TARGET);
    assert.equal(err.nonRetryable, true);
    return true;
  });
});
