import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Worker, bundleWorkflowCode } from '@temporalio/worker';
import { QUEUE_FINDINGS, QUEUE_FIX, QUEUE_HEAVY, QUEUE_LIGHT } from '../../src/lib/task-queues.js';
import { fixtureWorkflowId } from '../helpers/fixture-workflow-ids.js';

const entry = fileURLToPath(new URL('../../src/workflows/public-audit.ts', import.meta.url));
const history = fileURLToPath(new URL('../fixtures/histories/stage3-audit-site-fanout.json', import.meta.url));

test('the audit history replays against the public role\'s narrow bundle', { timeout: 120_000 }, async () => {
  const workflowBundle = await bundleWorkflowCode({ workflowsPath: entry });
  await Worker.runReplayHistory(
    { workflowBundle },
    JSON.parse(await fs.readFile(history, 'utf8')),
    fixtureWorkflowId(history),
  );
});

test('the narrow bundle holds the audit workflow and no other workflow or queue name', { timeout: 120_000 }, async () => {
  const { code } = await bundleWorkflowCode({ workflowsPath: entry });
  assert.match(code, /auditSiteWorkflow/);
  for (const other of [
    'reviewPostWorkflow',
    'scorecardAuditWorkflow',
    'findingWorkflow',
    'verifyFindingWorkflow',
    'recheckFindingsWorkflow',
  ]) {
    assert.ok(!code.includes(other), `${other} is in the public role's bundle`);
  }
  for (const queue of [QUEUE_LIGHT, QUEUE_HEAVY, QUEUE_FINDINGS, QUEUE_FIX]) {
    assert.ok(!code.includes(queue), `${queue} is in the public role's bundle`);
  }
});
