import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ALL_TESTS,
  MOST_SHARDS,
  USUAL_SHARDS,
  assignShards,
  planShards,
  projectedSeconds,
  selectedFiles,
  splitOutputs,
} from '../../scripts/shard-tests.mjs';

const NONE = new Map<string, number[]>();
const split = (selection: string, saved = NONE) => splitOutputs(selection, { saved, splitId: '3', chrome: false });
const listsOf = (selection: string, saved = NONE) => {
  const { shards } = split(selection, saved).outputs;
  return (JSON.parse(shards ?? '[]') as { shard: number; count: number; tests: string }[]).map((each) => {
    const files = each.tests.split(' ');
    assert.equal(files.length, each.count);
    return files;
  });
};
const named = (count: number) => Array.from({ length: count }, (_, i) => `f${String(i).padStart(3, '0')}`);

test('with no saved times the full suite lands in the usual number of shards, every file exactly once, and the summary says so', () => {
  const lists = listsOf(ALL_TESTS);
  assert.equal(lists.length, USUAL_SHARDS);
  assert.deepEqual(lists.flat().sort(), selectedFiles(ALL_TESTS));
  assert.match(split(ALL_TESTS).summary, /have no saved time and take an estimate/);
});

test('with partial saved times every file still lands exactly once, and the summary names a file without a time', () => {
  const all = selectedFiles(ALL_TESTS);
  const saved = new Map(all.slice(1).map((file, i) => [file, [i % 7]]));
  assert.deepEqual(listsOf(ALL_TESTS, saved).flat().sort(), all);
  assert.ok(split(ALL_TESTS, saved).summary.includes(`1 have no saved time and take an estimate: ${all[0]}.`));
});

test('a selection starts no more shards than it has files, and names the split it belongs to', () => {
  const selection = 'tests/lib/shard-tests.test.ts tests/workflows/replay.test.ts';
  assert.deepEqual(listsOf(selection).map((files) => files.length), [1, 1]);
  assert.deepEqual(split(selection).outputs.split_id, '3');
  assert.equal(split(selection).outputs.shard_count, '2');
});

test('an empty selection is said in words, and starts no shard', () => {
  assert.deepEqual(split(' ').outputs, { split: 'empty' });
});

test('a name that is not a test file, and a glob that matches none, are refused', () => {
  assert.throws(() => split('tests/lib/gone.test.ts package.json'), /Not a test file under .*: tests\/lib\/gone\.test\.ts, package\.json$/);
  assert.throws(() => split('tests/no-such-folder/**/*.test.ts'), /no-such-folder/);
});

test('the heaviest files go first, each to the lightest shard', () => {
  const secondsOf = (file: string) => ({ a: 9, b: 6, c: 5 })[file] ?? 1;
  assert.deepEqual(assignShards(['d', 'c', 'b', 'a'], secondsOf, 2), [['a', 'd'], ['b', 'c']]);
});

test('a shard is projected as four files at a time, in the order it runs them', () => {
  const secondsOf = (file: string) => Number(file.slice(1));
  assert.equal(projectedSeconds([['a9', 'b8', 'c7', 'd6', 'e5'], ['f3']], secondsOf), 11);
});

test('a fifth and a sixth shard start only for a slow suite, and never a seventh', () => {
  const files = named(160);
  const shardsAt = (seconds: number, mayGrow = true) => planShards(files, () => seconds, mayGrow).length;
  assert.equal(shardsAt(7), USUAL_SHARDS, '70 seconds in four shards');
  assert.equal(shardsAt(9), 5, '90 seconds in four shards, 72 in five');
  assert.equal(shardsAt(30), MOST_SHARDS);
  assert.equal(shardsAt(30, false), USUAL_SHARDS, 'no projection to trust');
});

test('no shard is added when one long file sets the time', () => {
  const files = named(160);
  assert.equal(planShards(files, (file) => (file === 'f000' ? 82 : 3), true).length, USUAL_SHARDS);
});

test('a suite with few saved times stays at the usual number of shards', () => {
  const all = selectedFiles(ALL_TESTS);
  const saved = (known: number) => new Map(all.slice(0, known).map((file) => [file, [100]]));
  assert.equal(listsOf(ALL_TESTS, saved(10)).length, USUAL_SHARDS);
  assert.equal(listsOf(ALL_TESTS, saved(all.length)).length, MOST_SHARDS);
});
