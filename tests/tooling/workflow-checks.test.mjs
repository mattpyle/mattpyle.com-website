import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const WORKFLOWS = fileURLToPath(new URL('../../.github/workflows/', import.meta.url));
const ACTIONS = fileURLToPath(new URL('../../.github/actions/', import.meta.url));
const UNTESTABLE_ON_A_PULL_REQUEST = 'anthropics/claude-code-action';

const read = (path) => parse(readFileSync(path, 'utf8'));
const workflows = Object.fromEntries(
  readdirSync(WORKFLOWS)
    .filter((name) => name.endsWith('.yml'))
    .map((name) => [name, read(`${WORKFLOWS}${name}`)])
);
const composites = readdirSync(ACTIONS).map((name) => read(`${ACTIONS}${name}/action.yml`));

const stepsOf = (workflow) => Object.values(workflow.jobs).flatMap((job) => job.steps ?? []);
const usesOf = (steps) => steps.map((step) => step.uses).filter((uses) => uses && !uses.startsWith('./'));
const runsOnPullRequest = (workflow) => Object.hasOwn(workflow.on ?? {}, 'pull_request');

test('every action version the fix workflow uses runs on a pull request elsewhere, except the Claude action', () => {
  const tested = new Set([
    ...Object.entries(workflows)
      .filter(([name, workflow]) => name !== 'claude.yml' && runsOnPullRequest(workflow))
      .flatMap(([, workflow]) => usesOf(stepsOf(workflow))),
    ...composites.flatMap((action) => usesOf(action.runs.steps ?? [])),
  ]);
  const untested = usesOf(stepsOf(workflows['claude.yml'])).filter(
    (uses) => !uses.startsWith(`${UNTESTABLE_ON_A_PULL_REQUEST}@`) && !tested.has(uses)
  );
  assert.deepEqual(untested, [], 'claude.yml uses an action version that no pull-request workflow runs');
});

test('a path-filtered pull-request workflow runs when its own file changes, so an action bump in it is tested', () => {
  const missing = Object.entries(workflows)
    .filter(([, workflow]) => workflow.on?.pull_request?.paths)
    .filter(([name, workflow]) => !workflow.on.pull_request.paths.includes(`.github/workflows/${name}`))
    .map(([name]) => name);
  assert.deepEqual(missing, []);
});

test('the fix workflow checks out without storing the job token, so the Claude action pushes with its own credential', () => {
  const checkout = stepsOf(workflows['claude.yml']).find((step) => step.uses?.startsWith('actions/checkout@'));
  assert.ok(checkout, 'claude.yml has a checkout step');
  assert.equal(checkout.with?.['persist-credentials'], false);
});

test('the consultant image builds on a pull request that changes any of its inputs', () => {
  const workflow = workflows['consultant-image.yml'];
  assert.deepEqual(workflow.on.pull_request.paths, [
    'agents/consultant/Dockerfile',
    '.dockerignore',
    'package.json',
    'package-lock.json',
    'agents/consultant/package.json',
    'agents/consultant/src/worker.ts',
    'agents/consultant/src/logging.ts',
    'agents/consultant/src/sdk-compat.ts',
    '.github/workflows/consultant-image.yml',
  ]);
  const build = stepsOf(workflow).find((step) => step.uses?.startsWith('docker/build-push-action@'));
  assert.equal(build.with.file, 'agents/consultant/Dockerfile');
  assert.equal(build.with.push, false);
});
