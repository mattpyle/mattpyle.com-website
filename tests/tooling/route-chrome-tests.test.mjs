import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { parse } from 'yaml';
import { findBash } from '../helpers/bash.mjs';
import { resolveRelative } from '../helpers/import-graph.mjs';
import { pushRepo, route, routeIn } from '../helpers/route-changes.mjs';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const CHROME_FLAG = 'STEWARD_CHROME_TESTS';
const FULL = 'tests/**/*.test.ts';
const slashed = (file) => file.replaceAll('\\', '/');

/** @param {string[]} files */
const browserOfEach = (files) => new Map(files.map((file) => [file, route(file).browser]));

function chromeTests() {
  const cwd = join(repo, 'agents/steward');
  return globSync('tests/**/*.test.ts', { cwd })
    .map((file) => ({ file: slashed(join('agents/steward', file)), source: readFileSync(join(cwd, file), 'utf8') }))
    .filter(({ source }) => source.includes(CHROME_FLAG));
}

test('every real-Chrome test, each file it imports directly and each fixture it names turn Chrome on', () => {
  const fixtures = globSync('agents/steward/tests/fixtures/**/*.*', { cwd: repo }).map(slashed);
  const wanted = new Set();
  const tests = chromeTests();
  assert.ok(tests.length >= 5);
  for (const { file, source } of tests) {
    wanted.add(file);
    for (const { fileName: specifier } of ts.preProcessFile(source, true, true).importedFiles) {
      if (!specifier.startsWith('.')) continue;
      const target = resolveRelative(join(repo, file), specifier.replace(/\.js$/, '.ts')) ?? resolveRelative(join(repo, file), specifier);
      assert.ok(target, `${file} imports ${specifier}, which was not found`);
      wanted.add(slashed(relative(repo, target)));
    }
    for (const fixture of fixtures) if (source.includes(`${basename(fixture)}'`)) wanted.add(fixture);
  }
  assert.ok(wanted.has('agents/steward/src/activities/scorecard.ts'), 'a dynamic import is followed');
  assert.ok(wanted.has('agents/steward/tests/fixtures/audit-request-baseline.json'), 'a named fixture is followed');
  const browser = browserOfEach([...wanted]);
  const missing = [...wanted].filter((file) => browser.get(file) !== 'true');
  assert.deepEqual(missing, [], 'add these files to the browser rows of scripts/route-changes.sh and to the table in ci.yml');
});

test('the browser runners and the Dockerfile turn Chrome on, and the routing files, a package file and other Steward code do not', () => {
  const on = ['src/lib/agent-audit/vetting-proxy.ts', 'src/lib/cdp-connection.ts', 'src/lib/lighthouse-signed-fetch.ts', 'src/lib/request-signing-interceptor.ts', 'Dockerfile'].map((name) => `agents/steward/${name}`);
  for (const [file, browser] of browserOfEach(on)) assert.equal(browser, 'true', file);
  const off = route('.github/workflows/ci.yml', 'scripts/route-changes.sh', 'scripts/select-steward-tests.mjs', 'package.json', 'agents/steward/package.json', 'agents/steward/src/lib/findings.ts');
  assert.equal(off.browser, 'false');
  assert.equal(off.steward_tests, FULL);
  const own = route('agents/steward/package.json');
  assert.equal(own.browser, 'false');
  assert.equal(own.site, 'true');
});

const lockfile = (packages) => `${JSON.stringify({ name: 'x', lockfileVersion: 3, packages: { '': { name: 'x' }, ...packages } }, null, 2)}\n`;
const BROWSER_LOCK = {
  'node_modules/@axe-core/cli': { version: '1.0.0', dependencies: { chromedriver: '1' } },
  'node_modules/axe-core': { version: '1.0.0' },
  'node_modules/chrome-launcher': { version: '1.0.0' },
  'node_modules/chromedriver': { version: '1.0.0' },
  'node_modules/lighthouse': { version: '1.0.0', dependencies: { 'puppeteer-core': '1' } },
  'node_modules/puppeteer-core': { version: '1.0.0', optionalDependencies: { ws: '8' } },
  'node_modules/undici': { version: '1.0.0' },
  'node_modules/ws': { version: '8.0.0' },
  'node_modules/other': { version: '1.0.0', dependencies: { ws: '7' } },
  'node_modules/other/node_modules/ws': { version: '7.0.0' },
};
const without = (name) => Object.fromEntries(Object.entries(BROWSER_LOCK).filter(([entry]) => entry !== name));
const bumped = (name, version = '9.9.9') => ({ ...BROWSER_LOCK, [name]: { ...BROWSER_LOCK[name], version } });

function lockfileRepo(before) {
  const { dir, git } = pushRepo();
  const save = (text, message) => {
    writeFileSync(join(dir, 'package-lock.json'), text);
    git('add', '-A');
    git('commit', '-q', '-m', message);
  };
  if (before !== null) save(before, 'the lockfile before');
  return { dir, git, save, base: git('rev-parse', 'HEAD') };
}

function browserFor(before, after) {
  const { dir, save, base } = lockfileRepo(before);
  save(after, 'the lockfile after');
  const out = routeIn(dir, ['pull_request', base]);
  assert.equal(out.steward_tests, FULL);
  return out.browser;
}

const scratch = mkdtempSync(join(tmpdir(), 'browser-packages-'));
after(() => rmSync(scratch, { recursive: true, force: true }));
const [, BROWSER_PACKAGES] = /^browser_packages='([^']+)'$/m.exec(readFileSync(join(repo, 'scripts/route-changes.sh'), 'utf8')) ?? [];

function browserPackagesChanged(before, after) {
  writeFileSync(join(scratch, 'before.json'), before);
  writeFileSync(join(scratch, 'after.json'), after);
  const script = slashed(join(repo, 'scripts/browser-packages-changed.awk'));
  const answer = execFileSync(findBash(), ['-c', 'awk -v roots="$0" -f "$1" before.json after.json', BROWSER_PACKAGES, script], { cwd: scratch, encoding: 'utf8' });
  return answer.trim() !== 'unchanged';
}

test('a lockfile change turns Chrome on for a browser package and not for another package', () => {
  const before = lockfile(BROWSER_LOCK);
  assert.equal(browserFor(before, lockfile(bumped('node_modules/lighthouse'))), 'true');
  assert.equal(browserFor(before, lockfile(bumped('node_modules/other'))), 'false');
});

test('a browser package, or one it depends on at any path, counts as changed, and no other does', () => {
  const before = lockfile(BROWSER_LOCK);
  for (const name of ['node_modules/lighthouse', 'node_modules/@axe-core/cli', 'node_modules/puppeteer-core', 'node_modules/ws', 'node_modules/other/node_modules/ws']) {
    assert.equal(browserPackagesChanged(before, lockfile(bumped(name))), true, name);
  }
  assert.equal(browserPackagesChanged(before, lockfile(bumped('node_modules/other'))), false);
  assert.equal(browserPackagesChanged(before, lockfile({ ...BROWSER_LOCK, 'node_modules/new': { version: '1.0.0' } })), false);
});

test('a dependency that only the old or only the new lockfile holds counts as changed', () => {
  const extra = { ...BROWSER_LOCK, 'node_modules/chromedriver': { version: '1.0.0', dependencies: { tar: '1' } }, 'node_modules/tar': { version: '1.0.0' } };
  assert.equal(browserPackagesChanged(lockfile(BROWSER_LOCK), lockfile(extra)), true);
  assert.equal(browserPackagesChanged(lockfile(extra), lockfile(BROWSER_LOCK)), true);
});

test('a lockfile that cannot be compared turns Chrome on', () => {
  const same = lockfile(BROWSER_LOCK);
  assert.equal(browserFor(null, same), 'true', 'no lockfile before');
  assert.equal(browserFor('not a lockfile\n', same), 'true', 'a broken lockfile before');
  assert.equal(browserFor(same, `${JSON.stringify(JSON.parse(same))}\n`), 'true', 'another layout');
  assert.equal(browserFor(lockfile(without('node_modules/lighthouse')), lockfile({ ...without('node_modules/lighthouse'), 'node_modules/new': { version: '1.0.0' } })), 'true', 'a named package is gone');
});

test('the old lockfile comes from the commit the diff used: the merge parent, or the base when the caller asks', () => {
  const { dir, git, save, base } = lockfileRepo(lockfile(BROWSER_LOCK));
  git('checkout', '-q', '-b', 'branch');
  writeFileSync(join(dir, 'package.json'), 'a branch change\n');
  save(lockfile({ ...BROWSER_LOCK, 'node_modules/new': { version: '1.0.0' } }), 'the branch adds a package');
  git('checkout', '-q', 'master');
  save(lockfile(bumped('node_modules/lighthouse')), 'master takes a new Lighthouse');
  git('merge', '-q', '--no-edit', 'branch');
  assert.ok(git('rev-parse', 'HEAD^2'));
  assert.equal(routeIn(dir, ['pull_request', base]).browser, 'false');
  assert.equal(routeIn(dir, ['pull_request', base, 'base']).browser, 'true');
});

test('the real lockfile holds every browser package, and only a change to one of them turns Chrome on', () => {
  const text = readFileSync(join(repo, 'package-lock.json'), 'utf8').replaceAll('\r\n', '\n');
  const change = (name) => {
    const lock = JSON.parse(text);
    lock.packages[name].version = '0.0.0-changed';
    return `${JSON.stringify(lock, null, 2)}\n`;
  };
  assert.equal(browserPackagesChanged(text, change('node_modules/astro')), false);
  assert.equal(browserPackagesChanged(text, change('node_modules/puppeteer-core')), true);
});

test('the Steward steps of ci.yml that need the Chrome flag take it from the browser output', () => {
  const { jobs } = parse(readFileSync(join(repo, '.github/workflows/ci.yml'), 'utf8'));
  assert.equal(jobs.changes.outputs.browser, '${{ steps.route.outputs.browser }}');
  const steps = jobs['steward-tests'].steps.filter((step) => /shard-tests\.mjs|run-tests\.mjs|check-test-budget\.mjs/.test(step.run ?? ''));
  assert.equal(steps.length, 3);
  for (const step of steps) assert.equal(step.env[CHROME_FLAG], "${{ needs.changes.outputs.browser == 'true' && '1' || '' }}", step.name);
});

test('the Monday run, and no pull request, gives the page that never settles the production load wait and a 90 second slice', () => {
  const { jobs } = parse(readFileSync(join(repo, '.github/workflows/steward-chrome.yml'), 'utf8'));
  const [run] = jobs.chrome.steps.filter((step) => step.env?.[CHROME_FLAG] === '1');
  assert.equal(run.env.STEWARD_PRODUCTION_LOAD_WAIT, '1');
  assert.doesNotMatch(readFileSync(join(repo, '.github/workflows/ci.yml'), 'utf8'), /STEWARD_PRODUCTION_LOAD_WAIT/);
  const source = readFileSync(join(repo, 'agents/steward/tests/lib/agent-audit-deep-never-settles.test.ts'), 'utf8');
  for (const line of [
    "const PRODUCTION_WAIT = process.env.STEWARD_PRODUCTION_LOAD_WAIT === '1';",
    'const SLICE_MS = PRODUCTION_WAIT ? 90_000 : 40_000;',
    'const LOAD_WAIT_MS = PRODUCTION_WAIT ? LIGHTHOUSE_LOAD_WAIT_MS : 5_000;',
  ]) assert.ok(source.includes(line), line);
});
