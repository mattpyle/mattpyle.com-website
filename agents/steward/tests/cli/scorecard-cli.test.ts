import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launchCli, runInProcess } from '../helpers/cli.js';

test('a present-relative --note is refused before the audit starts', async () => {
  const { code, out } = await runInProcess([
    'scorecard',
    '--dry-run',
    '--note',
    'Re-run to confirm the currently published numbers',
  ]);
  assert.equal(code, 1);
  assert.match(out, /--note reads as present-relative/);
  assert.match(out, /currently/);
  assert.doesNotMatch(out, /starting scorecard audit/);
});

test('an empty --note is refused rather than silently ignored', async () => {
  const { code, stdout, stderr } = await launchCli(['scorecard', '--note', '   ']);
  assert.equal(code, 1);
  assert.match(stderr, /--note needs some text/);
  assert.equal(stdout, '');
});

test('--note is listed in the help for scorecard', async () => {
  const { code, out } = await runInProcess(['scorecard', '--help']);
  assert.equal(code, 0);
  assert.match(out, /--note <text>/);
});
