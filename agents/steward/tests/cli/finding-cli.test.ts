import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launchCli, runInProcess } from '../helpers/cli.js';

test('a key that could traverse is refused before anything connects', async () => {
  const { code, stdout, stderr } = await launchCli(['finding', 'approve', '../../etc']);
  assert.equal(code, 1);
  assert.match(stderr, /Invalid key/);
  assert.equal(stdout, '');
});

test('fix refuses a key or a site that could traverse, before anything connects', async () => {
  const key = await runInProcess(['finding', 'fix', '../../etc']);
  assert.equal(key.code, 1);
  assert.match(key.out, /Invalid key/);
  const site = await runInProcess(['finding', 'fix', 'some-key', '--site', 'a/b']);
  assert.equal(site.code, 1);
  assert.match(site.out, /Invalid site/);
});

test('verify takes one key or --all-fixing, never both or neither, and refuses before anything connects', async () => {
  const neither = await runInProcess(['finding', 'verify']);
  assert.equal(neither.code, 1);
  assert.match(neither.out, /Give one finding key, or --all-fixing/);
  const both = await runInProcess(['finding', 'verify', 'some-key', '--all-fixing']);
  assert.equal(both.code, 1);
  assert.match(both.out, /Give one finding key, or --all-fixing/);
  const key = await runInProcess(['finding', 'verify', '../../etc']);
  assert.equal(key.code, 1);
  assert.match(key.out, /Invalid key/);
  const site = await runInProcess(['finding', 'verify', 'some-key', '--site', 'temporal-io']);
  assert.equal(site.code, 1);
  assert.match(site.out, /production origin of mattpyle-com only, not temporal-io/);
});

test('verify --pr takes one key and a pull request URL, and --reason must say something, all before anything connects', async () => {
  const notPr = await runInProcess(['finding', 'verify', 'some-key', '--pr', 'https://github.com/mattpyle/mattpyle.com-website/issues/356']);
  assert.equal(notPr.code, 1);
  assert.match(notPr.out, /is not a GitHub pull request URL/);
  const all = await runInProcess(['finding', 'verify', '--all-fixing', '--pr', 'https://github.com/mattpyle/mattpyle.com-website/pull/356']);
  assert.equal(all.code, 1);
  assert.match(all.out, /--pr names the fix of one finding/);
  const blank = await runInProcess(['finding', 'verify', 'some-key', '--reason', '  ']);
  assert.equal(blank.code, 1);
  assert.match(blank.out, /--reason must say something/);
});

test('verify --root takes scratch/<name> and one key, all before anything connects', async () => {
  for (const root of ['sites', 'scratch', 'scratch/../sites', 'tmp/verify-1', '/scratch/verify-1']) {
    const bad = await runInProcess(['finding', 'verify', 'some-key', '--root', root]);
    assert.equal(bad.code, 1, root);
    assert.match(bad.out, /is not scratch\/<name>/, root);
  }
  const all = await runInProcess(['finding', 'verify', '--all-fixing', '--root', 'scratch/verify-1']);
  assert.equal(all.code, 1);
  assert.match(all.out, /--root verifies one scratch copy/);
  const pr = await runInProcess([
    'finding', 'verify', 'some-key', '--root', 'scratch/verify-1',
    '--pr', 'https://github.com/mattpyle/mattpyle.com-website/pull/356',
  ]);
  assert.equal(pr.code, 1);
  assert.match(pr.out, /--root verifies one scratch copy/);
});

test('the spike verb is gone: the fixer starts from a finding, not a handoff path', async () => {
  const { code, out } = await runInProcess(['fixer', 'spike', 'docs/handoffs/x.md']);
  assert.equal(code, 1);
  assert.match(out, /unknown command 'fixer'/);
});

test('reject needs a reason', async () => {
  const { code, out } = await runInProcess(['finding', 'reject', 'some-key']);
  assert.equal(code, 1);
  assert.match(out, /--reason/);
});

test('the finding verbs are listed in help', async () => {
  const { code, out } = await runInProcess(['finding', '--help']);
  assert.equal(code, 0);
  for (const verb of ['list', 'status', 'approve', 'reject', 'fix']) {
    assert.match(out, new RegExp(`\\b${verb}\\b`));
  }
  for (const verb of ['schedule', 'sync']) {
    assert.doesNotMatch(out, new RegExp(`^\\s+${verb}\\b`, 'm'));
  }
});
