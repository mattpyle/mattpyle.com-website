import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { findBash } from '../helpers/bash.mjs';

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

const INSTALL = './.github/actions/install';
const installers = [
  ...Object.entries(workflows).flatMap(([file, workflow]) =>
    Object.entries(workflow.jobs).map(([id, job]) => ({ name: `${file}: ${id}`, steps: job.steps ?? [] }))
  ),
  ...readdirSync(ACTIONS).map((name) => ({ name: `${name}/action.yml`, steps: read(`${ACTIONS}${name}/action.yml`).runs.steps ?? [] })),
].filter(({ steps }) => steps.some((step) => step.uses === INSTALL));

test('no job or action that restores node_modules also restores the npm download cache', () => {
  assert.ok(installers.length > 0, 'something uses the install action');
  for (const { name, steps } of installers) {
    const setups = steps.filter((step) => step.uses?.startsWith('actions/setup-node@'));
    assert.ok(setups.length > 0, `${name} sets up Node`);
    for (const { with: inputs } of setups) {
      assert.equal(inputs.cache, undefined, name);
      assert.equal(inputs['package-manager-cache'], false, name);
    }
  }
});

const installSteps = read(`${ACTIONS}install/action.yml`).runs.steps;

function readChromeVersion(dpkgQuery) {
  const dir = mkdtempSync(path.join(tmpdir(), 'chrome-version-'));
  try {
    const output = path.join(dir, 'output');
    writeFileSync(output, '');
    const script = `dpkg-query() { ${dpkgQuery}; }\ngoogle-chrome-stable() { echo 'Chrome was started' >&2; exit 9; }\n${installSteps.find((step) => step.id === 'chrome').run}`;
    const run = spawnSync(findBash(), ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
      env: { ...process.env, GITHUB_OUTPUT: output.split(path.sep).join('/') },
      encoding: 'utf8',
    });
    assert.equal(run.error, undefined);
    return { ok: run.status === 0, output: readFileSync(output, 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the install action reads the Chrome version from the package database, without the package revision', () => {
  assert.deepEqual(readChromeVersion("printf '159.0.8154.58-1'"), { ok: true, output: 'version=159.0.8154.58\n' });
});

test('the install action stops on a Chrome version that is missing or is not four numbers', () => {
  for (const answer of ['return 1', "printf ''", "printf '159.0.8154-1'", "printf '1:159.0.8154.58-1'", "printf '159.0.8154.58~beta-1'"]) {
    assert.deepEqual(readChromeVersion(answer), { ok: false, output: '' }, answer);
  }
});

test('the node_modules key names the system, the Node version, the Chrome version and the lockfile', () => {
  assert.equal(
    installSteps.find((step) => step.id === 'modules').with.key,
    "node-modules-${{ runner.os }}-node24-chrome-${{ steps.chrome.outputs.version }}-${{ hashFiles('package-lock.json') }}"
  );
});
