import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALL_TESTS, assignShards, shardOf, unmapped } from '../../scripts/shard-tests.mjs';

const everyShard = (selection: string[], count: number) =>
  Array.from({ length: count }, (_, i) => shardOf(selection, i + 1, count));

test('the full suite lands in the shards with every file exactly once', () => {
  const [all] = everyShard([ALL_TESTS], 1);
  const split = everyShard([ALL_TESTS], 4);
  assert.deepEqual(split.flat().sort(), [...all].sort());
  assert.ok(split.every((files) => files.length > 0));
});

test('a selection runs whole across the shards, and each file stays in its full-suite shard', () => {
  const selection = ['tests/lib/shard-tests.test.ts', 'tests/workflows/replay.test.ts', 'tests/console/**/*.test.ts'];
  const split = everyShard(selection, 4);
  const full = everyShard([ALL_TESTS], 4);
  const [expected] = everyShard(selection, 1);
  assert.deepEqual(split.flat().sort(), [...expected].sort());
  split.forEach((files, i) => assert.ok(files.every((file) => full[i].includes(file))));
});

test('the heaviest files go first, each to the lightest shard', () => {
  const weights = { defaultSeconds: 1, seconds: { a: 9, b: 6, c: 5 } };
  assert.deepEqual(assignShards(['d', 'c', 'b', 'a'], weights, 2), [['a', 'd'], ['b', 'c']]);
});

test('a file the weights do not name still lands in exactly one shard, and is reported', () => {
  const files = ['known', 'new-b', 'new-a'];
  const weights = { defaultSeconds: 2, seconds: { known: 3 } };
  assert.deepEqual(assignShards(files, weights, 2), [['known'], ['new-a', 'new-b']]);
  assert.deepEqual(unmapped(files, weights), ['new-b', 'new-a']);
});

test('a name that is not a test file, and a shard that does not exist, are refused', () => {
  assert.throws(() => shardOf(['tests/lib/gone.test.ts'], 1, 4), /gone\.test\.ts/);
  assert.throws(() => shardOf([ALL_TESTS], 5, 4), /No shard 5 of 4/);
});
