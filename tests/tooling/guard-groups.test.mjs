import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const read = (path) => readFileSync(`${REPO}${path}`, 'utf8');

const { jobs } = parse(read('.github/workflows/a11y.yml'));
const guard = jobs.guard;
const runStep = guard.steps.find((step) => String(step.run).includes('a11y:run'));

function listed(group) {
  const env = { ...process.env, A11Y_GUARD_GROUP: group };
  if (!group) delete env.A11Y_GUARD_GROUP;
  const out = execFileSync(process.execPath, ['node_modules/@playwright/test/cli.js', 'test', '--list', '--grep-invert', '@golden|@axe'], {
    cwd: REPO,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return out.split('\n').filter((line) => line.includes(' › '));
}

test('the guard matrix is exactly the focus group and the rest group, and no job takes a shard', () => {
  const groups = guard.strategy.matrix.include.map((entry) => entry.group).sort();
  assert.deepEqual(groups, ['focus', 'rest']);
  assert.equal(runStep.env.A11Y_GUARD_GROUP, '${{ matrix.group }}');
  assert.ok(!runStep.run.includes('--shard'));
});

test('the focus group names spec files that exist', () => {
  const config = read('playwright.config.ts');
  const named = [...config.matchAll(/FOCUS_SPECS = \[([^\]]*)\]/g)][0][1].match(/'[^']+'/g).map((name) => name.slice(1, -1));
  const specs = readdirSync(`${REPO}tests/a11y`).filter((name) => name.endsWith('.spec.ts'));
  assert.ok(named.length > 0);
  for (const name of named) assert.ok(specs.includes(name), `${name} is in tests/a11y`);
});

test('every guard test runs in exactly one of the two groups', () => {
  const all = listed('');
  const focus = listed('focus');
  const rest = listed('rest');
  assert.ok(all.length > 0 && focus.length > 0 && rest.length > 0);
  assert.equal(focus.length + rest.length, all.length);
  assert.deepEqual([...focus, ...rest].sort(), [...all].sort());
  assert.deepEqual(focus.filter((line) => rest.includes(line)), []);
});
