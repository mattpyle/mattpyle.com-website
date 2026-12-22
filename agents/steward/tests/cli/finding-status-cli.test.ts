import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useServer, exec, STEWARD, CLI, SITE, env, status, start, withWorker } from '../helpers/finding-status-cli.js';

useServer();

test('an open run at waiting-fix leads with run: open, then its step', async () => {
  await withWorker(async () => {
    await start('open-one', { mode: 'open', step: 'waiting-fix', gate: 'done' });
    const lines = await status('open-one');
    assert.equal(lines[0], `  finding/${SITE}/open-one`);
    assert.equal(lines[1], '  run: open');
    assert.equal(lines[2], '  step: waiting-fix  (stop after resolved)');
    assert.equal(lines[3], '  gate: done');
    assert.ok(!lines.includes('  last state:'));
  });
});

test('a verdict taken in Discord is shown with its source', async () => {
  await withWorker(async () => {
    await start('discord-one', {
      mode: 'open',
      step: 'waiting-fix',
      gate: 'done',
      verdict: { status: 'approved', reason: 'Approved in Discord.', source: 'discord', at: '2026-11-21T18:00:00.000Z' },
    });
    const lines = await status('discord-one');
    assert.ok(lines.includes('  verdict: approved (source discord, at 2026-11-21T18:00:00.000Z)'), lines.join('\n'));
    assert.ok(lines.includes('  reason: Approved in Discord.'));
  });
});

test('a watching run says it watches production, not where it stops (stage 4)', async () => {
  await withWorker(async () => {
    await start('watching-one', { mode: 'open', step: 'watching', gate: 'done' });
    const lines = await status('watching-one');
    assert.equal(lines[2], '  step: watching  (measures production daily until the fix is live)');
  });
});

test('measure-now through the CLI refuses a finding with no run, and a run that does not take it, with the reason', async () => {
  const measure = (key: string) =>
    exec(process.execPath, ['--import', 'tsx', CLI, 'finding', 'measure-now', key, '--site', SITE], {
      cwd: STEWARD,
      env: { ...process.env, TEMPORAL_ADDRESS: env.address, TEMPORAL_NAMESPACE: env.namespace ?? 'default', TEMPORAL_API_KEY: '' },
    }).then(
      () => assert.fail('measure-now succeeded'),
      (err: { code?: number; stderr?: string; stdout?: string }) => err,
    );
  const none = await measure('nobody');
  assert.notEqual(none.code, 0);
  assert.match(`${none.stderr}${none.stdout}`, new RegExp(`No run finding/${SITE}/nobody, so nobody has nothing to measure[.]`));
  await withWorker(async () => {
    await start('not-watching', { mode: 'open', step: 'waiting-fix', gate: 'done' });
    const refused = await measure('not-watching');
    assert.notEqual(refused.code, 0);
    assert.match(`${refused.stderr}${refused.stdout}`, /Steward did not measure not-watching:/);
  });
});

test('a run parked at its verdict says the gate holds a verdict that is not written (STW-689)', async () => {
  await withWorker(async () => {
    await start('held-one', {
      mode: 'open',
      step: 'parked',
      gate: 'held',
      verdict: { status: 'approved', reason: 'Real.', source: 'cli', at: '2026-11-25T18:00:00Z' },
    });
    const lines = await status('held-one');
    assert.ok(lines.includes('  gate: held (the approved verdict is not written)'), lines.join('\n'));
  });
});

test('a run whose fix record is still being written says its PR is open, not that it waits for one (STW-689)', async () => {
  const pr = 'https://github.com/mattpyle/mattpyle.com-website/pull/402';
  const issue = 'https://github.com/mattpyle/mattpyle.com-website/issues/102';
  await withWorker(async () => {
    await start('recording-one', { mode: 'open', step: 'fixing', gate: 'done', prUrl: pr, issueUrl: issue, pendingWrite: true });
    const recording = await status('recording-one');
    assert.ok(recording.includes(`  PR: ${pr}  (open; its record is being written)`), recording.join('\n'));
    assert.ok(!recording.some((l) => l.includes('waiting for the PR') || l.includes('last PR:')), recording.join('\n'));
    await start('waiting-one', { mode: 'open', step: 'fixing', gate: 'done', prUrl: pr, issueUrl: issue });
    const waiting = await status('waiting-one');
    assert.ok(waiting.includes(`  issue: ${issue}  (waiting for the PR)`), waiting.join('\n'));
    assert.ok(waiting.includes(`  last PR: ${pr}`), waiting.join('\n'));
  });
});
