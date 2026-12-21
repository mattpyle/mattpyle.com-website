import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const { jobs } = parse(readFileSync(fileURLToPath(new URL('../../.github/workflows/ci.yml', import.meta.url)), 'utf8'));
const verdict = jobs.steward.steps.find((step) => step.name === 'Report the Steward result');

const GREEN = { CHANGES: 'success', WANTED: 'true', TYPECHECK: 'success', TESTS: 'success', SPLIT: 'shards' };
const passes = (env) => {
  const run = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', verdict.run], { env: { ...process.env, ...GREEN, ...env }, encoding: 'utf8' });
  assert.equal(run.error, undefined);
  return run.status === 0;
};

test('the Steward result passes for green shards, an empty split and a pull request that does not reach Steward', () => {
  assert.ok(passes({}));
  assert.ok(passes({ SPLIT: 'empty', TESTS: 'skipped' }));
  assert.ok(passes({ WANTED: 'false', SPLIT: '', TYPECHECK: 'skipped', TESTS: 'skipped' }));
});

test('skipped shards fail the Steward result unless the split says the selection is empty', () => {
  assert.ok(!passes({ SPLIT: '', TESTS: 'skipped' }));
  assert.ok(!passes({ SPLIT: 'shards', TESTS: 'skipped' }));
  assert.ok(!passes({ SPLIT: '' }));
});

test('a failed shard, typecheck or routing job fails the Steward result', () => {
  assert.ok(!passes({ TESTS: 'failure' }));
  assert.ok(!passes({ SPLIT: 'empty', TESTS: 'failure' }));
  assert.ok(!passes({ TYPECHECK: 'failure' }));
  assert.ok(!passes({ CHANGES: 'failure', WANTED: '', SPLIT: '', TYPECHECK: 'skipped', TESTS: 'skipped' }));
});

test('every step after the routing step continues on error and runs only for Steward, so the split cannot block another pull request', () => {
  const { steps } = jobs.changes;
  const after = steps.slice(steps.findIndex((step) => step.id === 'route') + 1);
  assert.ok(after.length > 0);
  assert.deepEqual(after.filter((step) => step['continue-on-error'] !== true).map((step) => step.name), []);
  const direct = after.filter((step) => step.if === "steps.route.outputs.steward == 'true'");
  assert.deepEqual(after.filter((step) => !direct.includes(step)).map((step) => step.id), ['split']);
  assert.equal(after.find((step) => step.id === 'split').if, "steps.select.outcome == 'success' && steps.node.outcome == 'success'");
});

test('only master saves test times, and the coverage check comes before the save', () => {
  const all = Object.values(jobs).flatMap((job) => job.steps ?? []);
  const saves = all.filter((step) => String(step.with?.path).includes('steward/test-times') && !step.uses.startsWith('actions/cache/restore@'));
  assert.equal(saves.length, 1);
  assert.match(saves[0].uses, /^actions\/cache\/save@/);
  assert.match(saves[0].if, /github\.ref == 'refs\/heads\/master'/);
  const { steps } = jobs.steward;
  const check = steps.findIndex((step) => String(step.run).includes('check-shard-coverage.mjs'));
  assert.ok(check > 0 && check < steps.indexOf(saves[0]));
  assert.equal(steps[check]['continue-on-error'], undefined);
});

test('the shard jobs keep the names that the drift command reads', () => {
  const shards = jobs['steward-tests'];
  assert.equal(shards.name, 'Steward test shard (${{ matrix.shard }}/${{ strategy.job-total }})');
  assert.ok(shards.steps.some((step) => step.name?.startsWith('Run Steward tests')));
});
