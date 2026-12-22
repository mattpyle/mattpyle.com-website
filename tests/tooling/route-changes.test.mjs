import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { findBash } from '../helpers/bash.mjs';
import { modulesReachedFrom } from '../helpers/import-graph.mjs';

const script = fileURLToPath(new URL('../../scripts/route-changes.sh', import.meta.url));

function route(...files) {
  const dir = mkdtempSync(join(tmpdir(), 'route-changes-'));
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  for (const file of files) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), 'changed\n');
  }
  git('add', '-A');
  git('commit', '-q', '-m', 'change');
  git('remote', 'add', 'origin', dir);
  const output = join(dir, '.routing');
  execFileSync(findBash(), [script, 'pull_request', base], {
    cwd: dir,
    env: { ...process.env, GITHUB_OUTPUT: output, RUNNER_TEMP: mkdtempSync(join(tmpdir(), 'route-scratch-')) },
    stdio: 'ignore',
  });
  return Object.fromEntries(
    readFileSync(output, 'utf8')
      .split('\n')
      .filter((line) => line.includes('='))
      .map((line) => line.split('='))
  );
}

test('markdown the site serves or builds from is a site change', () => {
  for (const file of ['public/agents.md', 'src/data/skills/a-skill.md', 'src/content/writing/post.md']) {
    assert.equal(route(file).site, 'true', file);
  }
});

test('markdown that documents the repository builds no preview', () => {
  for (const file of ['README.md', 'CLAUDE.md', 'agents/steward/README.md', 'agents/consultant/README.md']) {
    assert.equal(route(file).site, 'false', file);
  }
});

const FULL = 'tests/**/*.test.ts';

test('content and data run Steward on the tests the selection script lists, not the full suite', () => {
  for (const file of ['src/content/changelog/a-fix.md', 'src/content/writing/post.md', 'src/data/scorecard-runs.json', 'src/data/skills/a-skill.md']) {
    const out = route(file);
    assert.equal(out.steward, 'true', file);
    assert.equal(out.site, 'true', file);
    assert.equal(out.steward_tests, 'select', file);
    assert.equal(out.browser, 'false', file);
  }
});

test('a site file Steward keeps a copy of runs Steward on the selection script', () => {
  for (const file of ['src/content.config.ts', 'scripts/fix-log-entries.mjs', 'scripts/lib/fix-metadata.mjs']) {
    const out = route(file);
    assert.equal(out.steward, 'true', file);
    assert.equal(out.steward_tests, 'select', file);
  }
});

test('content beside a Steward file, a console file or a page still goes to the selection script', () => {
  assert.equal(route('src/content/writing/post.md', 'agents/steward/src/lib/findings.ts').steward_tests, 'select');
  assert.equal(route('src/content/writing/post.md', 'agents/steward/src/console/server.ts').steward_tests, 'select');
  assert.equal(route('src/data/scorecard-runs.json', 'src/pages/index.astro').steward_tests, 'select');
});

test('the install, the workflow file and the routing scripts keep the full Steward suite, with content or alone', () => {
  for (const file of ['package.json', 'package-lock.json', '.github/workflows/ci.yml', 'scripts/route-changes.sh', 'scripts/select-steward-tests.mjs']) {
    assert.equal(route(file).steward_tests, FULL, file);
    assert.equal(route(file).steward, 'true', file);
    assert.equal(route('src/content/writing/post.md', file).steward_tests, FULL, `content and ${file}`);
  }
});

test('a console-only change keeps the console tests, and a page alone skips Steward', () => {
  assert.equal(route('agents/steward/src/console/server.ts').steward_tests, 'tests/console/**/*.test.ts');
  assert.equal(route('src/pages/index.astro').steward, 'false');
});

test('a change outside src/ and public/ runs the tooling suite', () => {
  for (const file of ['scripts/look.mjs', 'lint/scope.mjs', '.github/workflows/ci.yml', 'tests/tooling/route-changes.test.mjs', 'package.json', 'agents/steward/src/lib/findings.ts']) {
    assert.equal(route(file).tooling, 'true', file);
  }
});

test('a Steward-only change runs the tooling suite, whose select-steward-tests test reads the real Steward tree, and not the site suite', () => {
  const out = route('agents/steward/tests/workflows/a-new-reader.test.ts');
  assert.equal(out.tooling, 'true');
  assert.equal(out.site, 'false');
});

test('a change to a Steward script that the accessibility guard imports runs the guard', () => {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const entries = ['split-guard.mjs', 'guard-reporter.mjs', 'save-guard-times.mjs'];
  const reached = new Set(entries.flatMap((name) => [...modulesReachedFrom(join(root, 'scripts', name), root).keys()]));
  const outside = [...reached].filter((file) => !file.startsWith('scripts/'));
  assert.ok(outside.includes('agents/steward/scripts/shard-tests.mjs'));
  for (const file of outside) assert.equal(route(file).site, 'true', file);
});

test('a scripts/ change runs both the site suite and the tooling suite', () => {
  const out = route('scripts/look.mjs');
  assert.equal(out.site, 'true');
  assert.equal(out.tooling, 'true');
});

test('the site job runs the tooling suite when routing asks for it, the site steps when it asks for those, and no job runs on Windows', () => {
  const { jobs } = parse(readFileSync(fileURLToPath(new URL('../../.github/workflows/ci.yml', import.meta.url)), 'utf8'));
  const site = jobs.site;
  assert.equal(site.if, "needs.changes.outputs.site == 'true' || needs.changes.outputs.tooling == 'true'");
  const tooling = site.steps.find((step) => step.run === 'npm run test:tooling');
  assert.ok(tooling, 'the site job has a step that runs npm run test:tooling');
  assert.equal(tooling.if, "needs.changes.outputs.tooling == 'true'");
  const suppressions = site.steps.find((step) => String(step.run).includes('check-suppression-counts.mjs'));
  assert.ok(suppressions, 'the site job has a step that compares the suppression counts');
  assert.equal(suppressions.if, "github.event_name == 'pull_request'");
  const siteOnly = site.steps.filter((step) => step.run && step !== suppressions && !['npm ci', 'npm run test:tooling'].includes(step.run));
  const ungated = siteOnly.filter((step) => !String(step.if).includes("needs.changes.outputs.site == 'true'")).map((step) => step.name);
  assert.deepEqual(ungated, []);
  const onWindows = Object.entries(jobs).filter(([, job]) => JSON.stringify(job['runs-on'] ?? '').includes('windows')).map(([name]) => name);
  assert.deepEqual(onWindows, []);
});

test('a page-only change, content or documentation skips the tooling suite and still runs the site suite', () => {
  const out = route('src/pages/index.astro', 'src/components/Header.astro', 'src/content/writing/post.md', 'public/agents.md', 'README.md');
  assert.equal(out.tooling, 'false');
  assert.equal(out.site, 'true');
});

const ignoreScript = fileURLToPath(new URL('../../scripts/vercel-ignore.sh', import.meta.url));

function branchWithMasterMergedIn(branchFile) {
  const dir = mkdtempSync(join(tmpdir(), 'route-merge-'));
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  const commit = (file, message) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), `${message}\n`);
    git('add', '-A');
    git('commit', '-q', '-m', message);
  };
  git('init', '-q', '-b', 'master');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  git('checkout', '-q', '-b', 'branch');
  commit(branchFile, 'the branch change');
  git('checkout', '-q', 'master');
  commit('agents/steward/src/lib/a-steward-file.ts', 'a steward change on master');
  git('checkout', '-q', 'branch');
  git('merge', '-q', '--no-edit', 'master');
  git('remote', 'add', 'origin', dir);
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  for (const name of ['route-changes.sh', 'vercel-ignore.sh']) {
    writeFileSync(join(dir, 'scripts', name), readFileSync(fileURLToPath(new URL(`../../scripts/${name}`, import.meta.url))));
  }
  return { dir, base: git('merge-base', 'HEAD', 'master') };
}

function routeIn(dir, args) {
  const output = join(dir, '.routing');
  execFileSync(findBash(), [script, ...args], {
    cwd: dir,
    env: { ...process.env, GITHUB_OUTPUT: output, RUNNER_TEMP: mkdtempSync(join(tmpdir(), 'route-scratch-')) },
    stdio: 'ignore',
  });
  return Object.fromEntries(
    readFileSync(output, 'utf8')
      .split('\n')
      .filter((line) => line.includes('='))
      .map((line) => line.split('='))
  );
}

function ignoreExit(dir) {
  const bash = findBash();
  try {
    execFileSync(bash, [ignoreScript], { cwd: dir, env: { ...process.env, VERCEL_ENV: 'preview' }, stdio: 'ignore' });
    return 0;
  } catch (err) {
    return err.status;
  }
}

test('a branch that merged master in is diffed from the merge base when the caller asks', () => {
  const { dir, base } = branchWithMasterMergedIn('src/pages/a-page.astro');
  assert.equal(routeIn(dir, ['pull_request', base]).site, 'false');
  assert.equal(routeIn(dir, ['pull_request', base, 'base']).site, 'true');
});

test('Vercel builds a preview for a site change on a branch that merged master in', () => {
  const { dir } = branchWithMasterMergedIn('src/pages/a-page.astro');
  assert.equal(ignoreExit(dir), 1);
});

test('Vercel skips a preview for a Steward-only branch that merged master in', () => {
  const { dir } = branchWithMasterMergedIn('agents/steward/src/lib/another-steward-file.ts');
  assert.equal(ignoreExit(dir), 0);
});

test('the comment rule and its config run the Steward and consultant lints', () => {
  for (const file of ['lint/comment-allow-list.mjs', 'eslint.config.mjs']) {
    const out = route(file);
    assert.equal(out.steward, 'true', file);
    assert.equal(out.consultant, 'true', file);
    assert.equal(out.site, 'true', file);
    assert.equal(out.steward_tests, 'select', file);
    assert.equal(out.browser, 'false', file);
  }
});

function parseOutput(output) {
  return Object.fromEntries(
    readFileSync(output, 'utf8')
      .split('\n')
      .filter((line) => line.includes('='))
      .map((line) => line.split('='))
  );
}

function pushRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'route-push-'));
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  const commit = (file, message) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), `${message}\n`);
    git('add', '-A');
    git('commit', '-q', '-m', message);
  };
  git('init', '-q', '-b', 'master');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  git('remote', 'add', 'origin', dir);
  return { dir, git, commit };
}

function routePush(dir, before) {
  const output = join(dir, '.routing');
  execFileSync(findBash(), [script, 'push', before], {
    cwd: dir,
    env: { ...process.env, GITHUB_OUTPUT: output, RUNNER_TEMP: mkdtempSync(join(tmpdir(), 'route-scratch-')) },
    stdio: 'ignore',
  });
  return parseOutput(output);
}

test('a push that changes only site files runs no Steward shard and no consultant job', () => {
  const { dir, git, commit } = pushRepo();
  const before = git('rev-parse', 'HEAD');
  commit('src/pages/a-page.astro', 'a page');
  const out = routePush(dir, before);
  assert.equal(out.site, 'true');
  assert.equal(out.tooling, 'true');
  assert.equal(out.steward, 'false');
  assert.equal(out.consultant, 'false');
  assert.equal(out.browser, 'false');
});

test('a push that changes a Steward file runs Steward on the selection, and a consultant file runs the consultant', () => {
  const { dir, git, commit } = pushRepo();
  const before = git('rev-parse', 'HEAD');
  commit('agents/steward/src/lib/findings.ts', 'a steward file');
  commit('agents/consultant/src/agent.ts', 'a consultant file');
  const out = routePush(dir, before);
  assert.equal(out.steward, 'true');
  assert.equal(out.steward_tests, FULL);
  assert.equal(out.consultant, 'true');
  assert.equal(out.site, 'true');
});

test('a push that changes one Steward source file runs the full suite, and a pull request with the same change selects', () => {
  const { dir, git, commit } = pushRepo();
  const before = git('rev-parse', 'HEAD');
  commit('agents/steward/src/lib/findings.ts', 'a steward file');
  assert.equal(routePush(dir, before).steward_tests, FULL);
  assert.equal(route('agents/steward/src/lib/findings.ts').steward_tests, 'select');
});

test('a push that changes only the findings console runs the full suite too', () => {
  const { dir, git, commit } = pushRepo();
  const before = git('rev-parse', 'HEAD');
  commit('agents/steward/src/console/server.ts', 'a console file');
  assert.equal(routePush(dir, before).steward_tests, FULL);
  assert.equal(route('agents/steward/src/console/server.ts').steward_tests, 'tests/console/**/*.test.ts');
});

test('a push that changes the install keeps the full Steward suite, and the real-Chrome test stays off', () => {
  const { dir, git, commit } = pushRepo();
  const before = git('rev-parse', 'HEAD');
  commit('package-lock.json', 'a lockfile');
  const out = routePush(dir, before);
  assert.equal(out.steward_tests, FULL);
  assert.equal(out.browser, 'false');
});

test('a push with no usable before runs everything: a new branch, an empty value and a force push', () => {
  const { dir, commit } = pushRepo();
  commit('src/pages/a-page.astro', 'a page');
  for (const before of ['0000000000000000000000000000000000000000', '', 'a'.repeat(40)]) {
    const out = routePush(dir, before);
    assert.equal(out.steward, 'true', `before ${before}`);
    assert.equal(out.consultant, 'true', `before ${before}`);
    assert.equal(out.steward_tests, FULL, `before ${before}`);
    assert.equal(out.site, 'true', `before ${before}`);
    assert.equal(out.tooling, 'true', `before ${before}`);
  }
});

test('a push of a merge commit is routed by everything it brought in, not by one parent', () => {
  const { dir, git, commit } = pushRepo();
  git('checkout', '-q', '-b', 'branch');
  commit('agents/steward/src/lib/findings.ts', 'a steward file on the branch');
  git('checkout', '-q', 'master');
  commit('src/pages/a-page.astro', 'a page on master');
  const before = git('rev-parse', 'HEAD');
  git('merge', '-q', '--no-ff', '--no-edit', 'branch');
  assert.ok(git('rev-parse', 'HEAD^2'));
  const out = routePush(dir, before);
  assert.equal(out.steward, 'true');
  assert.equal(out.steward_tests, FULL);
  const siteOnly = routePush(dir, git('rev-parse', 'HEAD'));
  assert.equal(siteOnly.steward, 'false');
});

test('a change to the Vercel ignore script builds and tests the site and runs no Steward shard', () => {
  const out = route('scripts/vercel-ignore.sh');
  assert.equal(out.site, 'true');
  assert.equal(out.tooling, 'true');
  assert.equal(out.steward, 'false');
  assert.equal(out.browser, 'false');
});

test('the Steward fixtures README is a Steward change that the selection script routes', () => {
  const routed = route('agents/steward/tests/fixtures/histories/README.md');
  assert.equal(routed.steward, 'true');
  assert.equal(routed.steward_tests, 'select');
});

test('a push that reaches Steward only through the comment rule runs the Steward typecheck and lint, not the full suite', () => {
  for (const file of ['lint/comment-allow-list.mjs', 'eslint.config.mjs']) {
    const { dir, git, commit } = pushRepo();
    const before = git('rev-parse', 'HEAD');
    commit(file, 'a lint change');
    const out = routePush(dir, before);
    assert.equal(out.steward, 'true', file);
    assert.equal(out.steward_tests, 'select', file);
    assert.equal(out.consultant, 'true', file);
  }
});

test('a push with a lint file and another Steward reason still runs the full Steward suite', () => {
  for (const other of ['agents/steward/src/lib/findings.ts', 'src/content/writing/post.md']) {
    const { dir, git, commit } = pushRepo();
    const before = git('rev-parse', 'HEAD');
    commit('lint/comment-allow-list.mjs', 'a lint change');
    commit(other, 'another change');
    assert.equal(routePush(dir, before).steward_tests, FULL, other);
  }
});

test('a benchmark-only change runs the benchmark job and the tooling suite, and no site suite, preview, Steward or consultant', () => {
  for (const file of ['agents/benchmark/uv.lock', 'agents/benchmark/pyproject.toml', 'agents/benchmark/benchmark/fetch.py']) {
    const out = route(file);
    assert.equal(out.benchmark, 'true', file);
    assert.equal(out.tooling, 'true', file);
    assert.equal(out.site, 'false', file);
    assert.equal(out.steward, 'false', file);
    assert.equal(out.consultant, 'false', file);
  }
});

test('a change to the benchmark and the site still runs the site suite', () => {
  const out = route('agents/benchmark/uv.lock', 'src/pages/index.astro');
  assert.equal(out.benchmark, 'true');
  assert.equal(out.site, 'true');
});

test('the benchmark job runs on the routing files and on nothing that cannot reach the rig', () => {
  for (const file of ['.github/workflows/ci.yml', 'scripts/route-changes.sh']) {
    assert.equal(route(file).benchmark, 'true', file);
  }
  for (const file of ['agents/benchmark/README.md', 'src/pages/index.astro', 'agents/steward/src/lib/findings.ts', 'agents/consultant/src/agent.ts', 'package-lock.json', 'scripts/look.mjs']) {
    assert.equal(route(file).benchmark, 'false', file);
  }
});

test('a push with no usable base runs the benchmark job, and a site-only push does not', () => {
  const { dir, git, commit } = pushRepo();
  const before = git('rev-parse', 'HEAD');
  commit('src/pages/a-page.astro', 'a page');
  assert.equal(routePush(dir, before).benchmark, 'false');
  assert.equal(routePush(dir, '').benchmark, 'true');
});

test('the benchmark job is skipped by its routing output, and installs from the lockfile', () => {
  const { jobs } = parse(readFileSync(fileURLToPath(new URL('../../.github/workflows/ci.yml', import.meta.url)), 'utf8'));
  assert.equal(jobs.changes.outputs.benchmark, '${{ steps.route.outputs.benchmark }}');
  assert.equal(jobs.benchmark.if, "needs.changes.outputs.benchmark == 'true'");
  const runs = jobs.benchmark.steps.map((step) => step.run).filter(Boolean);
  assert.deepEqual(runs, ['uv sync --locked', 'uv run --locked pytest']);
});
