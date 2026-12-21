import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { rerunArguments } from '../../scripts/check-test-budget.mjs';
import { RUNNER, RUN_OPTIONS } from '../../scripts/run-tests.mjs';

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8');

const scriptOf = (command: string) => {
  const [program, script] = command.trim().split(/\s+/);
  assert.equal(program, 'node');
  return script;
};

test('the package script, the CI shards and the budget re-run all start the one test runner', () => {
  const { scripts } = JSON.parse(read('../../package.json'));
  const steps = read('../../../../.github/workflows/ci.yml')
    .split(/^ +- name: /m)
    .filter((step) => step.startsWith('Run Steward tests ('));
  assert.equal(steps.length, 1, 'ci.yml has one step that runs the Steward tests');
  const command = steps[0].split(/\r?\n/).find((line) => line.trim().startsWith('node '));
  assert.ok(command, 'the step runs node');

  assert.equal(scriptOf(scripts.test), RUNNER);
  assert.equal(scriptOf(command), RUNNER);
  assert.equal(rerunArguments('tests/a.test.ts', 'times.jsonl')[0], RUNNER);
});

test('the runner loads the credential guard into every test process', () => {
  assert.ok(RUN_OPTIONS.execArgv.includes('./tests/helpers/no-real-credentials.ts'));
});
