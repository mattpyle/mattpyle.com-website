import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const { scripts } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const SUITES = { site: 'test', tooling: 'test:tooling' };
const CAPS = { test: 8, 'test:tooling': 4 };
const PLAYWRIGHT_LOCAL_WORKERS = 6;
const PLAYWRIGHT_CI_WORKERS = 4;

const words = (name) => scripts[name].split(/\s+/);
const globOf = (name) => words(name).at(-1);
const concurrencyOf = (name) => Number(words(name).find((word) => word.startsWith('--test-concurrency='))?.split('=')[1]);

function testFiles(folder) {
  return readdirSync(path.join(ROOT, folder), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.test\.[cm]?[jt]s$/.test(entry.name))
    .map((entry) => path.posix.join(path.relative(ROOT, entry.parentPath).split(path.sep).join('/'), entry.name));
}

const suiteOf = (file) => Object.keys(SUITES).filter((suite) => path.posix.matchesGlob(file, globOf(SUITES[suite])));

function importedHelpers(file, seen = new Set()) {
  const text = readFileSync(path.join(ROOT, file), 'utf8');
  for (const [, specifier] of text.matchAll(/from\s+['"](\.{1,2}\/[^'"]+)['"]/g)) {
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
    if (target.startsWith('tests/') && existsSync(path.join(ROOT, target)) && !seen.has(target)) {
      seen.add(target);
      importedHelpers(target, seen);
    }
  }
  return seen;
}

const spawns = (file) => /['"](?:node:)?child_process['"]/.test(readFileSync(path.join(ROOT, file), 'utf8'));

test('every test file under tests/ is in exactly one suite, the site suite or the tooling suite', () => {
  const files = testFiles('tests').filter((file) => !file.startsWith('tests/a11y/'));
  assert.ok(files.length > 0);
  const misplaced = files
    .map((file) => ({ file, suites: suiteOf(file) }))
    .filter(({ suites }) => suites.length !== 1)
    .map(({ file, suites }) => `${file}: ${suites.length === 0 ? 'in neither suite' : `in ${suites.join(' and ')}`}`);
  assert.deepEqual(misplaced, []);
});

test('no site test starts a child process, itself or through a helper: those go in tests/tooling/', () => {
  const site = testFiles('tests').filter((file) => suiteOf(file).includes('site'));
  const offenders = site.flatMap((file) =>
    [file, ...importedHelpers(file)].filter(spawns).map((spawner) => (spawner === file ? file : `${file} through ${spawner}`)),
  );
  assert.deepEqual(offenders, []);
});

test('npm test and npm run test:tooling each run under their concurrency cap', () => {
  for (const [name, cap] of Object.entries(CAPS)) {
    const concurrency = concurrencyOf(name);
    assert.ok(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= cap, `${name} has --test-concurrency=${concurrency}, cap ${cap}`);
  }
});

test('Playwright runs at most six workers on a developer machine and four in CI', async (t) => {
  const ci = process.env.CI;
  delete process.env.CI;
  t.after(() => {
    if (ci === undefined) delete process.env.CI;
    else process.env.CI = ci;
  });
  const { default: config } = await import(`${pathToFileURL(path.join(ROOT, 'playwright.config.ts')).href}?local`);
  assert.ok(Number.isInteger(config.workers) && config.workers <= PLAYWRIGHT_LOCAL_WORKERS, `workers is ${config.workers}`);
  process.env.CI = 'true';
  const { default: ciConfig } = await import(`${pathToFileURL(path.join(ROOT, 'playwright.config.ts')).href}?ci`);
  assert.equal(ciConfig.workers, PLAYWRIGHT_CI_WORKERS);
});
