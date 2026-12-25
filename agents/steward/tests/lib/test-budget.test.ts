import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { FILE_SECONDS, SLOW_SECONDS, TEST_SECONDS, confirmBreaches, overBudget } from '../../scripts/check-test-budget.mjs';
import testTimesReporter from '../../scripts/test-times-reporter.mjs';

const time = (name: string, seconds: number) => ({ file: 'tests/a.test.ts', name, seconds });
const whole = (file: string, seconds: number) => ({ file, seconds });

test('a test fails over the usual limit, and one tagged @slow only over the longer limit', () => {
  const over = overBudget([time('new', TEST_SECONDS + 0.1), time('under', TEST_SECONDS), time('opens a browser @slow', SLOW_SECONDS)]);
  assert.deepEqual(over.map((each) => [each.name, each.limit]), [['new', TEST_SECONDS]]);
  assert.deepEqual(overBudget([time('opens a browser @slow', SLOW_SECONDS + 0.1)]).map((each) => each.limit), [SLOW_SECONDS]);
});

test('a breach stands only when the file, run again alone, is still over or fails', () => {
  const breaches = overBudget([time('spike', 14), time('slow', 14)]);
  const again = { passed: true, times: [time('spike', 4), time('slow', 12)] };
  assert.deepEqual(confirmBreaches(breaches, () => again).map((each) => [each.name, each.alone]), [['slow', 12]]);
  assert.equal(confirmBreaches(breaches, () => ({ ...again, passed: false })).length, 2);
  assert.equal(confirmBreaches(breaches, () => ({ passed: true, times: [] })).length, 2);
});

test('a whole file has its own limit, longer when it holds a @slow test, and stands only when it is still over it alone', () => {
  const slow = { file: 'tests/slow.test.ts', name: 'opens a browser @slow', seconds: 1 };
  const over = overBudget([whole('tests/a.test.ts', FILE_SECONDS), whole('tests/b.test.ts', 31), whole(slow.file, SLOW_SECONDS), slow]);
  assert.deepEqual(over.map((each) => [each.file, each.limit]), [['tests/b.test.ts', FILE_SECONDS]]);
  assert.deepEqual(overBudget([whole(slow.file, SLOW_SECONDS + 1), slow]).map((each) => each.limit), [SLOW_SECONDS]);
  const alone = (seconds: number) => () => ({ passed: true, times: [whole('tests/b.test.ts', seconds), { ...time('one', 60), file: 'tests/b.test.ts' }] });
  assert.equal(confirmBreaches(over, alone(20)).length, 0);
  assert.deepEqual(confirmBreaches(over, alone(32)).map((each) => [each.file, each.alone]), [['tests/b.test.ts', 32]]);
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
