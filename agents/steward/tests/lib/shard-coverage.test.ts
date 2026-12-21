import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { coverageProblems, readRecords } from '../../scripts/check-shard-coverage.mjs';
import { STEWARD_DIR } from '../../scripts/test-seconds.mjs';

let dir: string;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-shard-coverage-'));
});

after(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const ran = (...files: string[]) => files.map((file) => ({ file, seconds: 1 }));

test('each selected file in exactly one record is no problem', () => {
  assert.deepEqual(coverageProblems(['a', 'b', 'c'], new Map([[1, ran('a', 'c')], [2, ran('b')]]), 2), []);
});

test('a selected file that ran in no shard, in two, or twice in one is named, and so is one nobody selected', () => {
  const problems = coverageProblems(['a', 'b', 'c'], new Map([[1, ran('a', 'b', 'x')], [2, ran('b')]]), 2);
  assert.deepEqual(problems, ['b ran 2 times, in shards 1 and 2.', 'c was selected and ran in no shard.', 'x ran and was not selected.']);
  assert.equal(coverageProblems(['a'], new Map([[1, ran('a', 'a')]]), 1).length, 1);
});

test('a shard with no record is a problem even when it had nothing left to run', () => {
  assert.deepEqual(coverageProblems(['a'], new Map([[1, ran('a')]]), 2), ['Shard 2 of 2 left no record of the files it ran.']);
});

const SELECTED = ['tests/lib/shard-coverage.test.ts', 'tests/lib/shard-tests.test.ts'];

function check(records: Record<string, string[]>, shardCount: string, selection = SELECTED.join(' ')) {
  const folder = fs.mkdtempSync(path.join(dir, 'records-'));
  for (const [shard, files] of Object.entries(records)) {
    const artefact = path.join(folder, `steward-test-times-1-${shard}`);
    fs.mkdirSync(artefact);
    const lines = files.flatMap((file) => [{ file, name: 'one', seconds: 1 }, { file, seconds: 2 }]);
    fs.writeFileSync(path.join(artefact, `shard-${shard}.jsonl`), lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
  }
  const run = spawnSync(process.execPath, ['scripts/check-shard-coverage.mjs', folder, shardCount], {
    cwd: STEWARD_DIR,
    env: { ...process.env, STEWARD_TESTS: selection },
    encoding: 'utf8',
  });
  return { folder, code: run.status, output: run.stdout + run.stderr };
}

test('the command passes on a whole run and says how many files it compared', () => {
  const { folder, code, output } = check({ 1: [SELECTED[0]], 2: [SELECTED[1]] }, '2');
  assert.equal(code, 0, output);
  assert.match(output, /^2 selected test files compared/m);
  assert.deepEqual([...readRecords(folder).keys()].sort(), [1, 2]);
});

test('the command fails on a lost file, a doubled file, no records, no selection and no shard count', () => {
  const lost = check({ 1: [SELECTED[0]], 2: [] }, '2');
  assert.match(lost.output, /::error::tests\/lib\/shard-tests\.test\.ts was selected and ran in no shard/);
  for (const each of [lost, check({ 1: SELECTED, 2: [SELECTED[1]] }, '2'), check({}, '2'), check({ 1: SELECTED }, '1', ''), check({ 1: SELECTED }, '')]) {
    assert.equal(each.code, 1, each.output);
  }
});
