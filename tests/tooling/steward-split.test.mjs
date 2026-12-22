import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { findBash } from '../helpers/bash.mjs';
import { writeList } from '../../agents/steward/scripts/shard-record.mjs';
import { shardOf } from '../../agents/steward/scripts/shard-tests.mjs';

const { jobs } = parse(readFileSync(fileURLToPath(new URL('../../.github/workflows/ci.yml', import.meta.url)), 'utf8'));
const verdict = jobs.steward.steps.find((step) => step.name === 'Report the Steward result');
const coverage = jobs.steward.steps.find((step) => step.name === 'Fail when a selected test file ran in no shard, or in two');
const shardList = jobs.changes.steps.find((step) => step.id === 'shards');

const root = mkdtempSync(path.join(tmpdir(), 'steward-split-'));
after(() => rmSync(root, { recursive: true, force: true }));
const slashed = (file) => file.split(path.sep).join('/');

function bash(step, env) {
  const run = spawnSync(findBash(), ['--noprofile', '--norc', '-e', '-c', step.run], { env: { ...process.env, ...env }, encoding: 'utf8' });
  assert.equal(run.error, undefined);
  return { ok: run.status === 0, output: run.stdout + run.stderr };
}

const GREEN = { CHANGES: 'success', WANTED: 'true', TYPECHECK: 'success', TESTS: 'success' };
const passes = (env) => bash(verdict, { ...GREEN, ...env }).ok;

test('the Steward result passes for green shards, and for a pull request that does not reach Steward', () => {
  assert.ok(passes({}));
  assert.ok(passes({ WANTED: 'false', TYPECHECK: 'skipped', TESTS: 'skipped' }));
});

test('skipped shards, a failed shard, a failed typecheck and a failed routing job each fail the Steward result', () => {
  assert.ok(!passes({ TESTS: 'skipped' }));
  assert.ok(!passes({ TESTS: 'failure' }));
  assert.ok(!passes({ TYPECHECK: 'failure' }));
  assert.ok(!passes({ CHANGES: 'failure', WANTED: '', TYPECHECK: 'skipped', TESTS: 'skipped' }));
});

function check(shards, { count = String(shards.length), change = () => {} } = {}) {
  const records = mkdtempSync(path.join(root, 'records-'));
  const folderOf = (shard) => path.join(records, `steward-test-times-2-${shard}`);
  shards.forEach((record, index) => {
    if (!record) return;
    mkdirSync(folderOf(index + 1));
    for (const [name, files] of Object.entries(record)) writeList(folderOf(index + 1), name, files);
  });
  change(folderOf);
  return bash(coverage, { ...coverage.env, SPLIT: '2', SHARDS: count, RECORDS: slashed(records) });
}

const SELECTED = ['tests/a.test.ts', 'tests/b-b.test.ts', 'tests/b.test.ts', 'tests/c.test.ts'];
const shardsRunning = (...ran) => ran.map((files) => ({ selected: SELECTED, ran: files }));
const [a, bb, b, c] = SELECTED;

test('the coverage check passes when each selected file ran once, a shard with nothing to run included', () => {
  const { ok, output } = check(shardsRunning([c, a], [b], [bb], []));
  assert.ok(ok, output);
  assert.match(output, /^4 selected test files compared with the 4 that 4 shards ran\.$/m);
});

test('the coverage check passes an empty selection that every shard was given', () => {
  const { ok, output } = check(Array(4).fill({ selected: [], ran: [] }));
  assert.ok(ok, output);
  assert.match(output, /^0 selected test files compared with the 0 that 4 shards ran\.$/m);
});

test('the coverage check names a lost file, a doubled file and a file nobody selected', () => {
  const lost = check(shardsRunning([a], [b], [bb], []));
  assert.ok(!lost.ok);
  assert.match(lost.output, /::error::tests\/c\.test\.ts was selected and ran in no shard\./);
  const doubled = check(shardsRunning([a, c], [b], [bb], [c]));
  assert.ok(!doubled.ok);
  assert.match(doubled.output, /::error::tests\/c\.test\.ts ran more than once\./);
  const extra = check(shardsRunning([a, c], [b], [bb], ['tests/x.test.ts']));
  assert.ok(!extra.ok);
  assert.match(extra.output, /::error::tests\/x\.test\.ts ran and was not selected\./);
});

test('the coverage check fails on a missing record, a missing list, a list cut short and no record at all', () => {
  const whole = shardsRunning([a, c], [b], [bb], []);
  const missingRecord = check([...whole.slice(0, 3), null]);
  assert.ok(!missingRecord.ok);
  assert.match(missingRecord.output, /Shard 4 of 4 left no list of the files that selected\./);
  const missingList = check([...whole.slice(0, 3), { selected: SELECTED }]);
  assert.ok(!missingList.ok);
  assert.match(missingList.output, /Shard 4 of 4 left no list of the files that ran\./);
  const cut = check(whole, { change: (folderOf) => writeFileSync(path.join(folderOf(4), 'ran.txt'), '') });
  assert.ok(!cut.ok);
  assert.match(cut.output, /Shard 4 of 4 left a broken list of the files that ran\./);
  assert.ok(!check([null, null, null, null]).ok);
  assert.ok(!check(whole, { count: '' }).ok);
  assert.ok(!check(whole, { count: '5' }).ok);
});

test('the coverage check fails when two shards were given different selections', () => {
  const { ok, output } = check([...shardsRunning([a, c], [b], [bb]), { selected: SELECTED.slice(1), ran: [] }]);
  assert.ok(!ok);
  assert.match(output, /Shards 1 and 4 were given different selections\./);
});

test('shards that split by different times are caught, and shards that split by the same times pass', () => {
  const same = () => 1;
  const other = (file) => SELECTED.indexOf(file) + 1;
  const split = (timesOf) => [1, 2, 3, 4].map((shard) => ({ selected: SELECTED, ran: shardOf(SELECTED, shard, 4, timesOf(shard)) }));
  assert.ok(check(split(() => other)).ok);
  const { ok, output } = check(split((shard) => (shard === 1 ? other : same)));
  assert.ok(!ok);
  assert.match(output, /ran more than once/);
  assert.match(output, /ran in no shard/);
});

function listShards(key) {
  const output = path.join(mkdtempSync(path.join(root, 'output-')), 'output');
  writeFileSync(output, '');
  assert.ok(bash(shardList, { TIMES_KEY: key, GITHUB_OUTPUT: slashed(output), GITHUB_RUN_ATTEMPT: '3' }).ok);
  return Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map((line) => line.split(/=(.*)/s).slice(0, 2)));
}

test('the shard count comes from the name of the saved times, and is four when there is none or it says something else', () => {
  for (const count of [4, 5, 6]) {
    const key = `steward-test-times-${count}-50931241845-1`;
    const listed = listShards(key);
    assert.deepEqual(JSON.parse(listed.shards), Array.from({ length: count }, (_, i) => i + 1));
    assert.deepEqual([listed.count, listed.times_key, listed.split], [String(count), key, '3']);
  }
  for (const key of ['', 'steward-test-times-7-1-1', 'steward-test-times-44-1-1', 'steward-test-times-1-1', 'x-steward-test-times-5-1-1']) {
    assert.equal(listShards(key).count, '4', key);
    assert.equal(listShards(key).shards, '[1,2,3,4]');
  }
});

test('the routing job and the Steward result start no Node and install nothing, and the routing job cannot fail on the shard list', () => {
  for (const job of ['changes', 'steward']) {
    for (const step of jobs[job].steps) {
      assert.doesNotMatch(String(step.run), /\b(node|npm|npx)\b/, `${job}: ${step.name}`);
      assert.doesNotMatch(String(step.uses), /setup-node|actions\/install/, `${job}: ${step.name}`);
    }
  }
  const { steps } = jobs.changes;
  const added = steps.slice(steps.findIndex((step) => step.id === 'route') + 1);
  assert.deepEqual(added.map((step) => step.id), ['times', 'shards']);
  for (const step of added) {
    assert.equal(step['continue-on-error'], true);
    assert.equal(step.if, "steps.route.outputs.steward == 'true'");
  }
  assert.equal(added[0].with['lookup-only'], true);
});

test('a shard restores the exact times the routing job named, or fails', () => {
  const restore = jobs['steward-tests'].steps.find((step) => step.name === 'Restore the Steward test times');
  assert.equal(restore.with.key, '${{ needs.changes.outputs.steward_times_key }}');
  assert.equal(restore.with['restore-keys'], undefined);
  assert.equal(restore.with['fail-on-cache-miss'], true);
});

test('only a green push to master saves test times, in a job that no other job waits for', () => {
  const saving = Object.entries(jobs).filter(([, job]) =>
    (job.steps ?? []).some((step) => String(step.with?.path).includes('steward/test-times') && !step.uses.startsWith('actions/cache/restore@')),
  );
  assert.deepEqual(saving.map(([name]) => name), ['steward-times']);
  const save = jobs['steward-times'];
  assert.match(save.if, /^github\.event_name == 'push' && github\.ref == 'refs\/heads\/master' && /);
  assert.doesNotMatch(save.if, /always|failure|cancelled/);
  assert.ok(save.needs.includes('steward'));
  assert.deepEqual(Object.entries(jobs).filter(([, job]) => [job.needs].flat().includes('steward-times')), []);
});

test('the shard jobs keep the names that the drift command reads', () => {
  const shards = jobs['steward-tests'];
  assert.equal(shards.name, 'Steward test shard (${{ matrix.shard }}/${{ strategy.job-total }})');
  assert.ok(shards.steps.some((step) => step.name?.startsWith('Run Steward tests')));
});
