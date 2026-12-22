import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ALL_TESTS,
  MOST_SHARDS,
  USUAL_SHARDS,
  assignShards,
  projectedSeconds,
  selectedFiles,
  shardCount,
  shardOf,
} from '../../scripts/shard-tests.mjs';
import { STEWARD_DIR, secondsEstimator, type SavedTimes } from '../../scripts/test-seconds.mjs';

const NONE: SavedTimes = new Map();
const everyShard = (files: string[], count: number, saved = NONE) =>
  Array.from({ length: count }, (_, i) => shardOf(files, i + 1, count, secondsEstimator({ saved, chrome: false })));
const named = (count: number) => Array.from({ length: count }, (_, i) => `f${String(i).padStart(3, '0')}`);

let dir: string;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-shard-tests-'));
});

after(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

test('with no, partial or full saved times the full suite lands in the shards with every file exactly once', () => {
  const all = selectedFiles(ALL_TESTS);
  for (const known of [0, 100, all.length]) {
    const lists = everyShard(all, USUAL_SHARDS, new Map(all.slice(0, known).map((file, i) => [file, [i % 7]])));
    assert.deepEqual(lists.flat().sort(), all);
    assert.ok(lists.every((files) => files.length > 0));
  }
});

test('a selection smaller than the shards leaves some of them with nothing to run', () => {
  const selected = selectedFiles('tests/lib/shard-tests.test.ts tests/workflows/replay.test.ts');
  assert.deepEqual(everyShard(selected, USUAL_SHARDS).map((files) => files.length), [1, 1, 0, 0]);
  assert.deepEqual(selectedFiles(' '), []);
});

test('a name that is not a test file, a glob that matches none, and a shard that does not exist are refused', () => {
  assert.throws(() => selectedFiles('tests/lib/gone.test.ts package.json'), /Not a test file under .*: tests\/lib\/gone\.test\.ts, package\.json$/);
  assert.throws(() => selectedFiles('tests/no-such-folder/**/*.test.ts'), /no-such-folder/);
  assert.throws(() => shardOf([], 5, 4, () => 1), /No shard 5 of 4/);
  assert.throws(() => shardOf([], 1, NaN, () => 1), /No shard/);
});

test('the command writes the selection it split, and hands on its own share', () => {
  const run = (tests: string | undefined, name: string) => {
    const folder = path.join(dir, name);
    const env = { ...process.env, GITHUB_OUTPUT: '', GITHUB_STEP_SUMMARY: path.join(dir, `${name}.md`), STEWARD_TESTS: tests };
    if (tests === undefined) delete env.STEWARD_TESTS;
    const { status, stdout } = spawnSync(process.execPath, ['scripts/shard-tests.mjs', '1', '4', folder], { cwd: STEWARD_DIR, env, encoding: 'utf8' });
    return { status, stdout, selected: path.join(folder, 'selected.txt') };
  };
  const one = run('tests/lib/shard-tests.test.ts', 'one');
  assert.equal(one.status, 0);
  assert.match(one.stdout, /^tests=tests\/lib\/shard-tests\.test\.ts\ncount=1$/m);
  assert.equal(fs.readFileSync(one.selected, 'utf8'), 'selected 1\ntests/lib/shard-tests.test.ts\n');
  assert.match(fs.readFileSync(path.join(dir, 'one.md'), 'utf8'), /1 have no saved time and take an estimate: tests\/lib\/shard-tests\.test\.ts\./);
  const empty = run('', 'empty');
  assert.match(empty.stdout, /^tests=\ncount=0$/m);
  assert.equal(fs.readFileSync(empty.selected, 'utf8'), 'selected 0\n');
  assert.notEqual(run(undefined, 'unset').status, 0);
});

test('the heaviest files go first, each to the lightest shard', () => {
  const secondsOf = (file: string) => ({ a: 9, b: 6, c: 5 })[file] ?? 1;
  assert.deepEqual(assignShards(['d', 'c', 'b', 'a'], secondsOf, 2), [['a', 'd'], ['b', 'c']]);
});

test('a shard is projected as four files at a time, in the order it runs them', () => {
  const secondsOf = (file: string) => Number(file.slice(1));
  assert.equal(projectedSeconds([['a9', 'b8', 'c7', 'd6', 'e5'], ['f3']], secondsOf), 11);
});

const countAt = (secondsOf: (file: string) => number, known = 160) => {
  const files = named(160);
  return shardCount(files, new Map(files.slice(0, known).map((file) => [file, [1]])), secondsOf);
};

test('a fifth and a sixth shard start only for a slow suite, and never a seventh', () => {
  assert.equal(countAt(() => 7), USUAL_SHARDS, '70 seconds in four shards');
  assert.equal(countAt(() => 9), 5, '90 seconds in four shards, 72 in five');
  assert.equal(countAt(() => 30), MOST_SHARDS);
});

test('no shard is added when one long file sets the time, or when few files have a saved time', () => {
  assert.equal(countAt((file) => (file === 'f000' ? 82 : 3)), USUAL_SHARDS);
  assert.equal(countAt(() => 30, 10), USUAL_SHARDS);
});
