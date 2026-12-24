import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useServer, SITE, status, start, withWorker } from '../helpers/finding-status-cli.js';

useServer();

test('a cancelled run says when it was cancelled, with no worker to replay it', async () => {
  await withWorker(async () => {
    const handle = await start('cancelled-one', { mode: 'open', step: 'waiting-fix', gate: 'done' });
    await handle.cancel();
    await handle.result().catch(() => undefined);
  });
  const lines = await status('cancelled-one');
  assert.match(lines[1], /^  run: cancelled at \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.match(lines[2], /^  failure: /);
  assert.equal(lines.length, 3);
});

test('a completed run prints its outcome, verify workflow and PR, with no worker to replay it', async () => {
  const prUrl = 'https://github.com/mattpyle/mattpyle.com-website/pull/402';
  await withWorker(async () => {
    const handle = await start('resolved-one', {
      mode: 'completed',
      step: 'done',
      gate: 'done',
      result: { outcome: 'resolved', verifyWorkflowId: `verify/${SITE}/resolved-one`, prUrl },
    });
    await handle.result();
  });
  const lines = await status('resolved-one');
  assert.match(lines[1], /^  run: completed at \d{4}-/);
  assert.deepEqual(lines.slice(2), [`  outcome: resolved (verify verify/${SITE}/resolved-one)`, `  PR: ${prUrl}`]);
});

test('a failed run prints the failure message on one line, with no worker to replay it', async () => {
  await withWorker(async () => {
    const handle = await start('failed-one', { mode: 'failed', step: 'fixing', gate: 'done', failure: 'The fixer\nran out of budget.' });
    await handle.result().catch(() => undefined);
  });
  const lines = await status('failed-one');
  assert.match(lines[1], /^  run: failed at /);
  assert.deepEqual(lines.slice(2), ['  failure: The fixer ran out of budget.']);
});
