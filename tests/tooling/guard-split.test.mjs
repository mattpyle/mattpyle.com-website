import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'yaml';

import { writeList } from '../../agents/steward/scripts/shard-record.mjs';
import { describeHalf, listedTests, specSeconds } from '../../scripts/lib/guard-tests.mjs';
import { runStep } from '../helpers/workflow-step.mjs';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const PLAYWRIGHT = path.join(REPO, 'node_modules/@playwright/test/cli.js');
const workflow = (name) => parse(readFileSync(path.join(REPO, '.github/workflows', name), 'utf8')).jobs;
const jobs = workflow('a11y.yml');
const stepOf = (job, name) => jobs[job].steps.find((step) => step.name === name);
const verdict = stepOf('guard-summary', 'Report the guard result');
const coverage = stepOf('guard-summary', 'Fail when a guard test ran in neither half, or in both');

const root = mkdtempSync(path.join(tmpdir(), 'guard-split-'));
after(() => rmSync(root, { recursive: true, force: true }));
const slashed = (file) => file.split(path.sep).join('/');
const folder = (name) => mkdtempSync(path.join(root, `${name}-`));

function node(args, env = {}, cwd = REPO) {
  const inherited = { ...process.env };
  for (const name of ['A11Y_RECORD', 'GITHUB_OUTPUT', 'GITHUB_STEP_SUMMARY', 'GUARD_TIMES_FILE', 'NODE_TEST_CONTEXT']) delete inherited[name];
  const run = spawnSync(process.execPath, args, { cwd, env: { ...inherited, ...env }, encoding: 'utf8', maxBuffer: 1 << 26 });
  assert.equal(run.error, undefined);
  return { ok: run.status === 0, stdout: run.stdout, output: run.stdout + run.stderr };
}

const listFile = path.join(root, 'guard-tests.json');
let listed;

before(() => {
  const run = node([PLAYWRIGHT, 'test', '--list', '--grep-invert', jobs.guard.env.NOT_GUARD, '--reporter=json']);
  assert.ok(run.ok, run.output);
  writeFileSync(listFile, run.stdout);
  listed = listedTests(JSON.parse(run.stdout));
});

function takeHalf(half, timesFile) {
  const record = folder('record');
  const output = path.join(record, 'output');
  const run = node(['scripts/split-guard.mjs', String(half), '2', listFile, record], { GITHUB_OUTPUT: output, GUARD_TIMES_FILE: timesFile });
  assert.ok(run.ok, run.output);
  const specs = readFileSync(output, 'utf8').trim().replace(/^specs=/, '').split(' ');
  return { specs, selected: readFileSync(path.join(record, 'selected.txt'), 'utf8'), log: run.output };
}

function savedTimes(files) {
  const file = path.join(folder('times'), 'times.json');
  writeFileSync(file, JSON.stringify({ files }));
  return file;
}

test('the two halves hold every listed spec once and every listed test, with saved times, with some, and with none', () => {
  const specs = [...new Set(listed.map(({ spec }) => spec))].sort();
  const timed = Object.fromEntries(specs.map((spec, index) => [spec, [index + 1]]));
  const some = Object.fromEntries(Object.entries(timed).slice(3));
  for (const times of [savedTimes(timed), savedTimes(some), path.join(root, 'gone.json')]) {
    const halves = [1, 2].map((half) => takeHalf(half, times));
    assert.deepEqual(halves.flatMap((half) => half.specs).sort(), specs.map((spec) => `tests/a11y/${spec}`));
    assert.ok(halves.every((half) => half.specs.length > 0));
    assert.equal(halves[0].selected, halves[1].selected);
    assert.match(halves[0].selected, new RegExp(`^selected ${listed.length}\n`));
  }
});

test('a half says in words when no times are saved, and names a spec that takes an estimate', () => {
  assert.match(takeHalf(1, path.join(root, 'gone.json')).log, /No times are saved, so the halves are split by number of tests and can be uneven\./);
  const saved = new Map([['a.spec.ts', [4]]]);
  assert.equal(describeHalf(2, ['a.spec.ts'], saved), 'Guard half 2: 1 spec files, each with a saved time.');
  assert.match(describeHalf(1, ['a.spec.ts', 'new.spec.ts'], saved), /1 have no saved time and take an estimate: new\.spec\.ts\./);
});

test('a spec takes the median of its saved times, or its number of tests at the mean seconds of a test', () => {
  const tests = [...Array(4).fill({ spec: 'a.spec.ts' }), ...Array(3).fill({ spec: 'new.spec.ts' })];
  const secondsOf = specSeconds(tests, new Map([['a.spec.ts', [7, 8, 90]]]));
  assert.deepEqual([secondsOf('a.spec.ts'), secondsOf('new.spec.ts')], [8, 6]);
  const byCount = specSeconds(tests, new Map());
  assert.deepEqual([byCount('a.spec.ts'), byCount('new.spec.ts')], [4, 3]);
});

test('a list with an error, an empty list and a half with no spec each stop the split', () => {
  assert.throws(() => listedTests({ suites: [], errors: [{ message: 'broken import' }] }), /broken import/);
  assert.throws(() => listedTests({ suites: [] }), /listed no guard test/);
  const one = path.join(root, 'one.json');
  writeFileSync(one, JSON.stringify({ suites: [{ title: 'a.spec.ts', specs: [{ id: 'x', file: 'a.spec.ts', title: 'only' }] }] }));
  const run = node(['scripts/split-guard.mjs', '2', '2', one, folder('record')]);
  assert.ok(!run.ok);
  assert.match(run.output, /Guard half 2 has no spec file/);
});

test('the reporter records each test under the line the list gives it, failed and skipped tests included, and the save keeps its seconds', () => {
  const project = folder('project');
  const library = pathToFileURL(path.join(REPO, 'node_modules/@playwright/test/index.mjs')).href;
  const reporter = path.join(REPO, 'scripts/guard-reporter.mjs');
  const records = folder('records');
  const record = path.join(records, 'guard-record-1-1');
  writeFileSync(path.join(project, 'playwright.config.mjs'), `export default { testDir: '.', reporter: [[${JSON.stringify(reporter)}, { folder: ${JSON.stringify(record)} }]] };\n`);
  writeFileSync(
    path.join(project, 'keyboard.spec.mjs'),
    `import { test } from ${JSON.stringify(library)};
     test('top', async () => { await new Promise((done) => setTimeout(done, 300)); });
     test.describe('outer', () => { test.describe(() => { test('a  spaced › title', () => {}); }); test.skip('skipped', () => {}); });
     test('fails', () => { throw new Error('on purpose'); });\n`,
  );
  const cli = (...args) => node([PLAYWRIGHT, 'test', ...args], {}, project);
  const lines = listedTests(JSON.parse(cli('--list', '--reporter=json').stdout)).map(({ line }) => line);
  assert.equal(lines.length, 4);
  assert.ok(!cli().ok);
  assert.equal(readFileSync(path.join(record, 'ran.txt'), 'utf8'), ['ran 4', ...lines.sort(), ''].join('\n'));

  const times = path.join(record, 'times.jsonl');
  const [time] = readFileSync(times, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(time.file, 'keyboard.spec.mjs');
  assert.ok(time.seconds >= 0.29 && time.seconds < 30, String(time.seconds));

  writeFileSync(times, `${JSON.stringify({ file: 'keyboard.spec.ts', seconds: 9.04 })}\n${JSON.stringify({ file: 'gone.spec.ts', seconds: 1 })}\n`);
  const target = savedTimes({ 'keyboard.spec.ts': [1, 2, 3, 4, 5], 'reflow.spec.ts': [7], 'deleted.spec.ts': [7] });
  assert.ok(node(['scripts/save-guard-times.mjs', records, target]).ok);
  assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')).files, { 'keyboard.spec.ts': [2, 3, 4, 5, 9], 'reflow.spec.ts': [7] });
  assert.ok(!node(['scripts/save-guard-times.mjs', folder('empty'), target]).ok);
});

const GREEN = { CHANGES: 'success', WANTED: 'true', GUARD: 'success' };
const passes = (env) => runStep(verdict, { ...GREEN, ...env }).ok;

test('the guard result passes for two green halves and for a pull request that does not reach the site, and for nothing else', () => {
  assert.ok(passes({}));
  assert.ok(passes({ WANTED: 'false', GUARD: 'skipped' }));
  for (const GUARD of ['failure', 'cancelled', 'skipped']) assert.ok(!passes({ GUARD }), GUARD);
  assert.ok(!passes({ CHANGES: 'failure', WANTED: 'false', GUARD: 'skipped' }));
});

const SELECTED = ['1 › a.spec.ts › one', '2 › a.spec.ts › two', '3 › b.spec.ts › it’s “three”'];
const [one, two, three] = SELECTED;

function check(...halves) {
  const records = folder('records');
  halves.forEach((ran, index) => {
    if (!ran) return;
    const record = path.join(records, `guard-record-3-${index + 1}`);
    mkdirSync(record);
    writeList(record, 'selected', SELECTED);
    if (ran !== 'no list') writeList(record, 'ran', ran);
  });
  return runStep(coverage, { ...coverage.env, SPLIT: '3', RECORDS: slashed(records) });
}

test('the guard check passes when each test ran in one half, and names a lost test, a doubled test and a missing record', () => {
  const whole = check([one, three], [two]);
  assert.ok(whole.ok, whole.output);
  assert.match(whole.output, /^3 selected guard tests compared with the 3 that 2 halves ran\.$/m);
  for (const [halves, message] of [
    [[[one], [two]], `::error::${three} was selected and ran in no half.`],
    [[[one, three], [two, three]], `::error::${three} ran more than once.`],
    [[[one, two, three], null], '::error::Half 2 of 2 left no list of the tests that ran.'],
    [[[one, two, three], 'no list'], '::error::Half 2 of 2 left no list of the tests that ran.'],
  ]) {
    const { ok, output } = check(...halves);
    assert.ok(!ok, message);
    assert.ok(output.includes(message), output);
  }
  assert.ok(!check(null, null).ok);
});

test('the guard and Steward compare their records with the same text', () => {
  const steward = workflow('ci.yml').steward.steps.find((step) => step.name === 'Fail when a selected test file ran in no shard, or in two');
  assert.equal(coverage.run, steward.run);
  assert.deepEqual(Object.keys(coverage.env), Object.keys(steward.env));
});

test('the guard is two halves, and each lists and runs the same tests', () => {
  assert.deepEqual(jobs.guard.strategy.matrix, { half: [1, 2] });
  assert.equal(coverage.env.SHARDS, '2');
  assert.match(stepOf('guard', 'List every guard test').run, /--list --grep-invert "\$NOT_GUARD" /);
  assert.match(stepOf('guard', 'Run accessibility guard checks (Playwright)').run, /a11y:run -- --grep-invert "\$NOT_GUARD" "\$\{specs\[@\]\}"/);
});

test('the routing job and the guard result start no Node, the result needs no checkout, and the routing job cannot fail on the times', () => {
  for (const job of ['changes', 'guard-summary']) {
    for (const step of jobs[job].steps) {
      assert.doesNotMatch(String(step.run), /\b(node|npm|npx)\b/, `${job}: ${step.name}`);
      assert.doesNotMatch(String(step.uses), /setup-node|actions\/install/, `${job}: ${step.name}`);
    }
  }
  assert.ok(jobs['guard-summary'].steps.every((step) => !String(step.uses).startsWith('actions/checkout')));
  const added = jobs.changes.steps.slice(jobs.changes.steps.findIndex((step) => step.id === 'route') + 1);
  assert.deepEqual(added.map((step) => step.id), ['times', 'split']);
  assert.ok(added.every((step) => step['continue-on-error'] === true));
  assert.equal(added[0].with['lookup-only'], true);
});

test('both halves restore the exact times the routing job named, or fail', () => {
  const restore = stepOf('guard', "Restore the guard's spec times");
  assert.equal(restore.with.key, '${{ needs.changes.outputs.times_key }}');
  assert.equal(restore.with['restore-keys'], undefined);
  assert.equal(restore.with['fail-on-cache-miss'], true);
});

test('only a green push to master saves spec times, in a job that no other job waits for', () => {
  const saving = Object.entries(jobs).filter(([, job]) =>
    job.steps.some((step) => String(step.with?.path).includes('a11y/spec-times') && !step.uses.startsWith('actions/cache/restore@')),
  );
  assert.deepEqual(saving.map(([name]) => name), ['guard-times']);
  const save = jobs['guard-times'];
  assert.match(save.if, /^github\.event_name == 'push' && github\.ref == 'refs\/heads\/master' && /);
  assert.doesNotMatch(save.if, /always|failure|cancelled/);
  assert.ok(save.needs.includes('guard-summary'));
  assert.deepEqual(Object.entries(jobs).filter(([, job]) => [job.needs].flat().includes('guard-times')), []);
});
