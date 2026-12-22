import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PARTS, report } from '../../scripts/run-check.mjs';

const passed = { name: 'lint', status: 0, output: 'lint is clean\n' };
const failed = { name: 'check:types', status: 2, output: 'a type error\n' };

test('npm run check fails when either part fails, and passes when both pass', () => {
  assert.equal(report([passed, { ...failed, status: 0 }]).status, 0);
  assert.equal(report([failed, passed]).status, 2);
  assert.equal(report([passed, failed]).status, 2);
});

test('the output of a failed part comes last, where a reader of the tail finds it', () => {
  for (const results of [[failed, passed], [passed, failed]]) {
    assert.ok(report(results).text.endsWith('a type error\ncheck:types: failed, exit 2\n'));
  }
});

test('npm run check runs the type check and the lint', () => {
  const { scripts } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(scripts.check, 'node scripts/run-check.mjs');
  assert.equal(scripts['check:types'], 'astro check');
  assert.deepEqual(PARTS.filter((name) => !scripts[name]), []);
});
