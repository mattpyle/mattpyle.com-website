import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launchCli, runInProcess } from '../helpers/cli.js';

test('an unknown action is named, with the six that exist', async () => {
  const { code, stdout, stderr } = await launchCli(['scorecard-schedule', 'describe']);
  assert.equal(code, 1);
  assert.equal(stdout, '');
  assert.match(stderr, /Unknown action "describe"/);
  assert.match(stderr, /status, create, pause, unpause, trigger, delete/);
});

test('a create-only option is refused on status too, so the read-only verb stays honest', async () => {
  const { code, out } = await runInProcess(['scorecard-schedule', 'status', '--at', '09:00']);
  assert.equal(code, 1);
  assert.match(out, /--at applies to `create` only/);
});

test('a create-only option on another verb is refused, not ignored', async () => {
  const { code, out } = await runInProcess(['scorecard-schedule', 'unpause', '--at', '09:00']);
  assert.equal(code, 1);
  assert.match(out, /--at applies to `create` only/);
});

test('--note is refused on a verb that records no note', async () => {
  const { code, out } = await runInProcess(['scorecard-schedule', 'trigger', '--note', 'why']);
  assert.equal(code, 1);
  assert.match(out, /--note applies to `pause` and `unpause` only/);
});

test('a malformed --at is rejected before anything is created', async () => {
  const { code, out } = await runInProcess(['scorecard-schedule', 'create', '--at', '25:00']);
  assert.equal(code, 1);
  assert.match(out, /--at must be a real time of day/);
});

test('the verb is listed in --help alongside the other scorecard verbs', async () => {
  const { code, out } = await runInProcess(['--help']);
  assert.equal(code, 0);
  assert.match(out, /scorecard-schedule/);
});
