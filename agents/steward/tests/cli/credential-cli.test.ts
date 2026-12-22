import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launchCli, runInProcess } from '../helpers/cli.js';

test('an unknown credential is named, with the two that exist', async () => {
  const { code, out } = await runInProcess(['credential', 'rotate', 'github-token']);
  assert.equal(code, 1);
  assert.match(out, /github-token is not a credential this command rotates/);
  assert.match(out, /temporal-metrics, healthcheck-base/);
});

test('--dry-run prints the seven-step plan for each credential and exits 0', async () => {
  for (const name of ['temporal-metrics', 'healthcheck-base']) {
    const { code, out } = await launchCli(['credential', 'rotate', name, '--dry-run']);
    assert.equal(code, 0, out);
    assert.ok(out.includes(`Plan for ${name} (dry run, no call is made)`), out);
    for (const step of ['1. issue', '2. store', '3. push', '4. env', '5. wait', '6. verify', '7. retire']) {
      assert.ok(out.includes(step), `${name} plan has ${step}`);
    }
  }
});

test('a bad --duration is refused before any call', async () => {
  const { code, stderr } = await launchCli(['credential', 'rotate', 'temporal-metrics', '--duration', 'soon']);
  assert.equal(code, 1);
  assert.match(stderr, /--duration soon is not a duration/);
});
