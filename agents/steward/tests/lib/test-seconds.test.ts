import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { addTimes } from '../../scripts/save-test-times.mjs';
import { KEPT_TIMES, STEWARD_DIR, median, readSavedTimes, secondsEstimator } from '../../scripts/test-seconds.mjs';

const DEEP_CHROME = 'tests/lib/agent-audit-deep-chrome.test.ts';
let dir: string;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-test-seconds-'));
});

after(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const saveAs = (name: string, text: string) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, text);
  return file;
};

test('saved times that are missing, broken or partly wrong give what can be read, and never throw', () => {
  assert.equal(readSavedTimes(undefined).size, 0);
  assert.equal(readSavedTimes(path.join(dir, 'gone.json')).size, 0);
  assert.equal(readSavedTimes(saveAs('cut.json', '{"files":{"a":[1')).size, 0);
  assert.equal(readSavedTimes(saveAs('other.json', '[]')).size, 0);
  const partial = saveAs('partial.json', JSON.stringify({ files: { a: [1, 'x', null, -2, 3], b: 'no', c: [], d: [4] } }));
  assert.deepEqual([...readSavedTimes(partial)], [['a', [1, 3]], ['d', [4]]]);
});

test('one slow run does not move the time of a file, and only the last few runs are kept', () => {
  const saved = new Map([['tests/a.test.ts', [10, 11, 10, 9, 10]]]);
  const times = addTimes(saved, [{ file: 'tests/a.test.ts', seconds: 60.04 }], ['tests/a.test.ts']).get('tests/a.test.ts') ?? [];
  assert.deepEqual(times, [11, 10, 9, 10, 60]);
  assert.equal(times.length, KEPT_TIMES);
  assert.equal(median(times), 10);
});

test('a run keeps the times of the files it did not run, and drops a file that is gone', () => {
  const saved = new Map([['tests/kept.test.ts', [5]], ['tests/gone.test.ts', [6]]]);
  const times = addTimes(saved, [{ file: 'tests/new.test.ts', seconds: 2 }], ['tests/new.test.ts', 'tests/kept.test.ts', 'tests/never.test.ts']);
  assert.deepEqual(Object.fromEntries(times), { 'tests/kept.test.ts': [5], 'tests/new.test.ts': [2] });
});

test('the save command adds a run to the times, names the shards for the next runs, and leaves the times alone when nothing ran', () => {
  const file = 'tests/lib/test-seconds.test.ts';
  const records = fs.mkdtempSync(path.join(dir, 'records-'));
  const target = path.join(dir, 'saved', 'times.json');
  const output = path.join(dir, 'save-output');
  fs.writeFileSync(output, '');
  const save = () =>
    spawnSync(process.execPath, ['scripts/save-test-times.mjs', records, target], { cwd: STEWARD_DIR, env: { ...process.env, GITHUB_OUTPUT: output }, encoding: 'utf8' });
  assert.equal(save().status, 0);
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.readFileSync(output, 'utf8'), '');
  fs.mkdirSync(path.join(records, 'one'));
  fs.writeFileSync(path.join(records, 'one', 'shard-1.jsonl'), `${JSON.stringify({ file, name: 'a test', seconds: 9 })}\n${JSON.stringify({ file, seconds: 3 })}\n`);
  assert.equal(save().status, 0);
  assert.deepEqual([...readSavedTimes(target)], [[file, [3]]]);
  assert.equal(fs.readFileSync(output, 'utf8'), 'shards=4\n');
});

test('a file with no time takes the mean of its folder, and with no folder its tests are counted', () => {
  const root = fs.mkdtempSync(path.join(dir, 'root-'));
  for (const folder of ['tests/x', 'tests/y']) fs.mkdirSync(path.join(root, folder), { recursive: true });
  fs.writeFileSync(path.join(root, 'tests/x/new.test.ts'), "test('one', () => {});\n");
  fs.writeFileSync(path.join(root, 'tests/y/short.test.ts'), "test('one', () => {});\n");
  fs.writeFileSync(path.join(root, 'tests/y/long.test.ts'), "test('one', () => {});\n".repeat(20));
  const secondsOf = secondsEstimator({ saved: new Map([['tests/x/a.test.ts', [10]], ['tests/x/b.test.ts', [20, 20]]]), chrome: false, root });
  assert.equal(secondsOf('tests/x/new.test.ts'), 15);
  assert.ok(secondsOf('tests/y/long.test.ts') > secondsOf('tests/y/short.test.ts'));
});

test('a real-Chrome file takes the time of a slow file when Chrome is on, and its saved time when it is off', () => {
  const saved = new Map([[DEEP_CHROME, [0.8]]]);
  assert.equal(secondsEstimator({ saved, chrome: false })(DEEP_CHROME), 0.8);
  assert.ok(secondsEstimator({ saved, chrome: true })(DEEP_CHROME) > 20);
  assert.ok(secondsEstimator({ chrome: true })(DEEP_CHROME) > 20);
  assert.ok(secondsEstimator({ chrome: false })(DEEP_CHROME) < 10);
});
