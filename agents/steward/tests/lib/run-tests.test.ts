import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RUNNER, filesToRun, isMissedChromeTest } from '../../scripts/run-tests.mjs';
import { readTimes, wholeFiles } from '../../scripts/shard-record.mjs';
import { ALL_TESTS } from '../../scripts/shard-tests.mjs';
import { CHROME_FLAG, STEWARD_DIR, secondsEstimator } from '../../scripts/test-seconds.mjs';
import { BUNDLE_FILE_ENV } from '../../scripts/test-workflow-bundle.mjs';
import { workflowBundle } from '../helpers/workflow-bundle.js';

let dir: string;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-run-tests-'));
});

after(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function write(name: string, body: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `import { test } from 'node:test';\nimport fs from 'node:fs';\n${body}\n`);
  return file;
}

const SEEN_FILE_ENV = 'STEWARD_TEST_SEEN_FILE';

function start(...args: string[]): Promise<{ code: number | null; output: string }> {
  return startWith({}, ...args);
}

function startWith(extra: Record<string, string>, ...args: string[]): Promise<{ code: number | null; output: string }> {
  const env = { ...process.env, [CHROME_FLAG]: '', ...extra };
  delete env.NODE_TEST_CONTEXT;
  delete env[BUNDLE_FILE_ENV];
  env[SEEN_FILE_ENV] = path.join(dir, 'seen.txt');
  const child = spawn(process.execPath, [RUNNER, ...args], { cwd: STEWARD_DIR, env });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, output }));
  });
}

test('the files of a glob start heaviest first, and files named one by one keep their order', () => {
  const root = fs.mkdtempSync(path.join(dir, 'root-'));
  for (const name of ['a', 'b', 'c', 'd']) fs.writeFileSync(path.join(root, `${name}.test.ts`), '');
  const secondsOf = (file: string) => ({ 'a.test.ts': 1, 'b.test.ts': 9, 'c.test.ts': 2 })[file] ?? 3;
  assert.deepEqual(filesToRun(['*.test.ts', 'a.test.ts'], secondsOf, root), ['b.test.ts', 'd.test.ts', 'c.test.ts', 'a.test.ts']);
  assert.deepEqual(filesToRun(['c.test.ts', 'b.test.ts'], secondsOf, root), ['c.test.ts', 'b.test.ts']);
});

test('the three longest Chrome files start first when the Chrome tests are on, and not when they are off', () => {
  const longest = ['tests/lib/agent-audit-deep-chrome.test.ts', 'tests/lib/agent-audit-deep-never-settles.test.ts', 'tests/lib/audit-chrome-signing.test.ts'];
  const first = (chrome: boolean) => filesToRun([ALL_TESTS], secondsEstimator({ chrome })).slice(0, 3);
  assert.deepEqual(first(true).sort(), longest);
  assert.ok(first(false).every((file) => !longest.includes(file)));
});

test('with Chrome on, a skipped or todo test counts as missed only in a file that names the flag, and never on Windows', () => {
  const chromeFile = write('names-the-flag.test.mjs', `const enabled = process.env.${CHROME_FLAG} === '1';`);
  const other = write('names-no-flag.test.mjs', '');
  const linux = { chrome: true, platform: 'linux' as const };
  assert.equal(isMissedChromeTest({ file: chromeFile, skip: true }, linux), true);
  assert.equal(isMissedChromeTest({ file: chromeFile, skip: 'a reason' }, linux), true);
  assert.equal(isMissedChromeTest({ file: chromeFile, todo: true }, linux), true);
  assert.equal(isMissedChromeTest({ file: chromeFile }, linux), false);
  assert.equal(isMissedChromeTest({ file: other, skip: true }, linux), false);
  assert.equal(isMissedChromeTest({ file: chromeFile, skip: true }, { ...linux, chrome: false }), false);
  assert.equal(isMissedChromeTest({ file: chromeFile, skip: true }, { ...linux, platform: 'win32' }), false);
});

const SKIPS_CHROME = `test('needs Chrome', { skip: 'not ${CHROME_FLAG}' }, () => {});`;

test('a run with Chrome on fails when a real-Chrome test is skipped', async () => {
  const on = await startWith({ [CHROME_FLAG]: '1' }, write('skips-chrome.test.mjs', SKIPS_CHROME));
  assert.equal(on.code, process.platform === 'win32' ? 0 : 1, on.output);
  if (process.platform !== 'win32') assert.match(on.output, /"needs Chrome" in .* did not run/);
});

test('a passing run exits 0 with a real-Chrome test skipped while Chrome is off, writes its times, and shares one bundle that it deletes', async () => {
  const times = path.join(dir, 'times.jsonl');
  const record = `test('reads the bundle', () => { const file = process.env.${BUNDLE_FILE_ENV}; fs.appendFileSync(process.env.${SEEN_FILE_ENV}, file + ' ' + (fs.statSync(file).size > 0) + '\\n'); });`;
  const files = [write('pass-one.test.mjs', record), write('pass-two.test.mjs', record), write('chrome-off.test.mjs', SKIPS_CHROME)];
  const { code, output } = await start(`--times=${times}`, ...files);
  assert.equal(code, 0, output);
  const measured = readTimes(times);
  assert.deepEqual(measured.filter((time) => time.name?.startsWith('reads')).map((time) => time.name), ['reads the bundle', 'reads the bundle']);
  assert.equal(wholeFiles(measured).length, 3);
  const lines = fs.readFileSync(path.join(dir, 'seen.txt'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(lines[0], lines[1], 'both files got the same bundle');
  const [bundle, filled] = lines[0].split(/ (?=\w+$)/);
  assert.equal(filled, 'true');
  assert.equal(fs.existsSync(path.dirname(bundle)), false, 'the folder is gone after the run');
});

test('every file process leaves one record: a file that passes, skips, is empty, exits early or crashes on load', async () => {
  const times = path.join(dir, 'every-file.jsonl');
  const names = ['kept-pass', 'kept-skip', 'kept-empty', 'kept-exit', 'kept-crash'];
  const bodies = ["test('passes', () => {});", "test('skips', { skip: true }, () => {});", '', "test('ends', () => {}); process.exit(0);", "throw new Error('no');"];
  const { output } = await start(`--times=${times}`, ...names.map((name, i) => write(`${name}.test.mjs`, bodies[i])));
  const files = wholeFiles(readTimes(times));
  assert.deepEqual(files.map((time) => path.basename(time.file, '.test.mjs')).sort(), [...names].sort(), output);
  assert.ok(files.every((time) => time.seconds > 0));
});

test('a failed test, and a file that crashes on load, each fail the run', async () => {
  const failing = write('fail.test.mjs', "test('fails', () => { throw new Error('no'); });");
  const crashing = write('crash.test.mjs', "test('never runs', () => {}); throw new Error('crashed on load');");
  const passing = write('pass.test.mjs', "test('passes', () => {});");
  const [failed, crashed] = await Promise.all([start(failing, passing), start(crashing, passing)]);
  assert.equal(failed.code, 1, failed.output);
  assert.equal(crashed.code, 1, crashed.output);
  assert.match(crashed.output, /crashed on load/);
});

test('an unknown flag, a pattern that matches no file and an empty list each stop the run before a test starts', async () => {
  const passing = write('stopped.test.mjs', "test('passes', () => {});");
  const [flag, unmatched, empty] = await Promise.all([start('--test-only', passing), start('tests/no-such-*.test.ts', passing), start()]);
  assert.match(flag.output, /--test-only/);
  assert.match(unmatched.output, /No test file matches tests\/no-such-\*\.test\.ts/);
  assert.match(empty.output, /Name the test files to run/);
  for (const { code, output } of [flag, unmatched, empty]) {
    assert.equal(code, 1, output);
    assert.doesNotMatch(output, /✔/);
  }
});

test('workflowBundle() reads the bundle its run built', async (t) => {
  const outer = process.env[BUNDLE_FILE_ENV];
  t.after(() => {
    if (outer === undefined) delete process.env[BUNDLE_FILE_ENV];
    else process.env[BUNDLE_FILE_ENV] = outer;
  });
  const file = path.join(dir, 'workflows.js');
  fs.writeFileSync(file, 'the bundle of this run');
  process.env[BUNDLE_FILE_ENV] = file;
  assert.deepEqual(await workflowBundle(), { code: 'the bundle of this run' });
});
