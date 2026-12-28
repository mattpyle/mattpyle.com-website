import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CREDENTIALS } from '../../src/lib/credentials.js';
import { launchCli, runInProcess } from '../helpers/cli.js';

test('an unknown credential is named, with the ones that exist', async () => {
  const { code, out } = await runInProcess(['credential', 'rotate', 'github-token']);
  assert.equal(code, 1);
  assert.match(out, /github-token is not a credential this command rotates/);
  for (const name of Object.keys(CREDENTIALS)) assert.ok(out.includes(name), `${name} is offered`);
});

test('--dry-run prints the seven-step plan for each credential and exits 0', async () => {
  for (const name of ['steward-temporal-metrics', 'steward-pc-claude', 'argus-temporal']) {
    const { code, out } = await launchCli(['credential', 'rotate', name, '--dry-run']);
    assert.equal(code, 0, out);
    assert.ok(out.includes(`Plan for ${name} (dry run, no call is made)`), out);
    for (const step of ['1. issue', '2. store', '3. push', '4. env', '5. wait', '6. verify', '7. retire']) {
      assert.ok(out.includes(step), `${name} plan has ${step}`);
    }
  }
});

test('a bad --duration is refused before any call', async () => {
  const { code, stderr } = await launchCli(['credential', 'rotate', 'steward-temporal-metrics', '--duration', 'soon']);
  assert.equal(code, 1);
  assert.match(stderr, /--duration soon is not a duration/);
});
