import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gatherTimes, weighFiles } from '../../scripts/refresh-test-weights.mjs';

const times = (seconds: number) => new Map([['tests/a.test.ts', seconds]]);

test('runs with no test times are skipped until ten that have them are read', () => {
  const ids = Array.from({ length: 60 }, (_, i) => i);
  const asked: number[] = [];
  const { perFile, measured } = gatherTimes(ids, (id: number) => {
    asked.push(id);
    return id % 5 === 0 ? times(id) : null;
  });
  assert.equal(measured, 10);
  assert.equal(perFile.get('tests/a.test.ts')?.length, 10);
  assert.equal(asked.at(-1), 45);
});

test('a list where no run has test times measures nothing', () => {
  assert.equal(gatherTimes([1, 2, 3], () => null).measured, 0);
});

test('a file no run measured keeps its old weight', () => {
  const weights = { defaultSeconds: 3, seconds: { 'tests/b.test.ts': 7 } };
  const seconds = weighFiles(['tests/a.test.ts', 'tests/b.test.ts', 'tests/c.test.ts'], new Map([['tests/a.test.ts', [10, 20, 30]]]), weights);
  assert.deepEqual(seconds, { 'tests/a.test.ts': 22, 'tests/b.test.ts': 7, 'tests/c.test.ts': 3 });
});
