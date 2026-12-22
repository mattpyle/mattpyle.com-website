import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { confirmBreaches, limitFor, overBudget, type TestBudget } from '../../scripts/check-test-budget.mjs';
import { CHROME_FLAG } from '../../scripts/test-seconds.mjs';
import testTimesReporter from '../../scripts/test-times-reporter.mjs';

const STEWARD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BUDGET: TestBudget = { budgetSeconds: 10, listedFactor: 1.5, slow: { 'tests/a.test.ts': { listed: 12, quick: 5 } }, fileSeconds: 50, slowFiles: { 'tests/long.test.ts': 80 } };
const time = (name: string, seconds: number) => ({ file: 'tests/a.test.ts', name, seconds });

test('an unlisted test fails over the budget, and a listed one only well past its entry', () => {
  const over = overBudget([time('new', 10.1), time('under', 9.9), time('listed', 17.9)], BUDGET);
  assert.deepEqual(over.map((each) => [each.name, each.limit]), [['new', 10]]);
  assert.deepEqual(overBudget([time('listed', 18.1)], BUDGET).map((each) => each.limit), [18]);
  assert.equal(limitFor(BUDGET, 'tests/a.test.ts', 'quick'), 10, 'an entry never lowers the budget');
});

test('a breach stands only when the file, run again alone, is still over or fails', () => {
  const breaches = overBudget([time('spike', 14), time('slow', 14)], BUDGET);
  const again = { passed: true, times: [time('spike', 4), time('slow', 12)] };
  assert.deepEqual(confirmBreaches(breaches, () => again).map((each) => [each.name, each.alone]), [['slow', 12]]);
  assert.equal(confirmBreaches(breaches, () => ({ ...again, passed: false })).length, 2);
  assert.equal(confirmBreaches(breaches, () => ({ passed: true, times: [] })).length, 2);
});

test('a whole file has its own limit, and stands only when it is still over it alone', () => {
  const whole = (file: string, seconds: number) => ({ file, seconds });
  const over = overBudget([whole('tests/a.test.ts', 49), whole('tests/b.test.ts', 51), whole('tests/long.test.ts', 119), time('quick', 1)], BUDGET);
  assert.deepEqual(over.map((each) => [each.file, each.limit]), [['tests/b.test.ts', 50]]);
  assert.equal(limitFor(BUDGET, 'tests/long.test.ts'), 120);
  const alone = (seconds: number) => () => ({ passed: true, times: [whole('tests/b.test.ts', seconds), { ...time('one', 60), file: 'tests/b.test.ts' }] });
  assert.equal(confirmBreaches(over, alone(30)).length, 0);
  assert.deepEqual(confirmBreaches(over, alone(52)).map((each) => [each.file, each.alone]), [['tests/b.test.ts', 52]]);
});

test('the reporter writes one line per test and one per file, by path from the working directory, and none per suite', async () => {
  const file = path.join(process.cwd(), 'tests', 'a.test.ts');
  async function* events() {
    yield { type: 'test:pass', data: { file, name: 'one', details: { type: 'test', duration_ms: 1500 } } };
    yield { type: 'test:pass', data: { file, name: 'group', details: { type: 'suite', duration_ms: 1500 } } };
    yield { type: 'test:complete', data: { file, name: 'one', nesting: 0, details: { duration_ms: 1500 } } };
    yield { type: 'test:complete', data: { file, name: file, nesting: 0, details: { duration_ms: 2500 } } };
    yield { type: 'test:pass', data: { file, name: file, nesting: 0, details: { duration_ms: 2500 } } };
    yield { type: 'test:diagnostic', data: { file, message: 'x' } };
  }
  const lines: string[] = [];
  for await (const line of testTimesReporter(events())) lines.push(line);
  assert.deepEqual(lines.map((line) => JSON.parse(line)), [time('one', 1.5), { file: 'tests/a.test.ts', seconds: 2.5 }]);
});

test('every entry of the baseline names a test that its file still holds', () => {
  const baseline: TestBudget = JSON.parse(readFileSync(path.join(STEWARD, 'test-budget.json'), 'utf8'));
  const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const [file, entries] of Object.entries(baseline.slow)) {
    const source = readFileSync(path.join(STEWARD, file), 'utf8');
    const titles = [...source.matchAll(/\btest\(\s*(['"`])((?:\\.|(?!\1).)*)\1/g)].map((match) =>
      new RegExp(`^${match[2].replace(/\\(['"`])/g, '$1').split(/\$\{[^}]*\}/).map(literal).join('.+')}$`),
    );
    for (const name of Object.keys(entries)) {
      assert.ok(titles.some((title) => title.test(name)), `${file} holds no test named "${name}"`);
    }
  }
  for (const file of Object.keys(baseline.slowFiles)) assert.ok(existsSync(path.join(STEWARD, file)), `${file} exists`);
});

test('no real-Chrome test file is allowed more than 40 seconds', () => {
  const baseline: TestBudget = JSON.parse(readFileSync(path.join(STEWARD, 'test-budget.json'), 'utf8'));
  const chromeFiles = globSync('tests/**/*.test.ts', { cwd: STEWARD })
    .map((file) => file.split(path.sep).join('/'))
    .filter((file) => readFileSync(path.join(STEWARD, file), 'utf8').includes(CHROME_FLAG));
  assert.ok(chromeFiles.length >= 6);
  for (const file of chromeFiles) assert.ok(limitFor(baseline, file) <= 40, `${file} may take ${limitFor(baseline, file)} s`);
});
