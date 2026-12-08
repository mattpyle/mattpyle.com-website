import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { RERUN_FLAGS } from '../../scripts/check-test-budget.mjs';

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8');

const nodeFlags = (command: string) => {
  const [program, ...rest] = command.trim().split(/\s+/);
  assert.equal(program, 'node');
  return rest.slice(0, -1).filter((token) => !token.startsWith('--test-reporter'));
};

test("the CI shards run node with the flags of the package's test script, the credential guard among them", () => {
  const { scripts } = JSON.parse(read('../../package.json'));
  const workflow = read('../../../../.github/workflows/ci.yml').replace(/\\\r?\n/g, ' ');
  const steps = workflow.split(/^ +- name: /m).filter((step) => step.startsWith('Run Steward tests ('));
  assert.equal(steps.length, 1, 'ci.yml has one step that runs the Steward tests');
  const command = steps[0].split(/\r?\n/).find((line) => line.trim().startsWith('node '));
  assert.ok(command, 'the step runs node');

  const flags = nodeFlags(scripts.test);
  assert.ok(flags.includes('./tests/helpers/no-real-credentials.ts'), 'the test script loads the credential guard');
  assert.deepEqual(nodeFlags(command), flags);
});

test("the budget's re-run has the flags of the package's test script, except --test-concurrency: it runs one file", () => {
  const { scripts } = JSON.parse(read('../../package.json'));
  const flags = nodeFlags(scripts.test).filter((flag) => !flag.startsWith('--test-concurrency='));
  assert.deepEqual(RERUN_FLAGS, flags);
});
