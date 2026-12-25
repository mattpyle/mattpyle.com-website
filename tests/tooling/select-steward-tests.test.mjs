import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  CHROME,
  DOCKERFILE,
  DOCKERFILE_START,
  FIXTURES_README,
  FIXTURES_README_READERS,
  FULL_GLOB,
  RULE_COPY_READERS,
  SITE_FOLDERS,
  SITE_READERS,
  TEST_FILE_READERS,
  UNREAD_FOLDERS,
  UNTESTED_FILES,
  selectTests,
} from '../../scripts/select-steward-tests.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const S = 'agents/steward';
const pick = (...changed) => selectTests({ changed });
const files = (...changed) => pick(...changed).files;
const readersOf = (folder) => Object.keys(SITE_READERS).filter((t) => SITE_READERS[t].includes(folder)).sort();

test('a Steward source file, a test helper, a fixture or a Steward asset runs the full suite', () => {
  for (const changed of [
    `${S}/src/lib/findings.ts`,
    `${S}/src/workflows/finding.ts`,
    `${S}/tests/helpers/real-site.ts`,
    `${S}/tests/fixtures/histories/x.bin`,
    `${S}/src/rubrics/ai-tells.md`,
    `${S}/vale/styles/x.yml`,
    `${S}/scripts/steward.mjs`,
    `${S}/tsconfig.json`,
    `${S}/package.json`,
  ]) {
    const result = pick(changed);
    assert.equal(result.mode, 'all', changed);
    assert.deepEqual(result.files, [], changed);
  }
});

test('a console file that reaches the script runs the full suite: a list cannot carry the console glob', () => {
  assert.equal(pick(`${S}/src/console/server.ts`).mode, 'all');
  assert.equal(pick('src/content/writing/post.md', `${S}/src/console/server.ts`).mode, 'all');
});

test('a changed test file runs itself and the tests that read test files', () => {
  const changed = `${S}/tests/lib/findings.test.ts`;
  const picked = pick(changed);
  assert.equal(picked.mode, 'list');
  assert.deepEqual(picked.files, ['tests/lib/findings.test.ts', ...TEST_FILE_READERS].sort());
  assert.deepEqual(files(changed, `${S}/CLAUDE.md`, `${S}/tests/CLAUDE.md`), picked.files);
  assert.equal(pick(changed, `${S}/src/lib/findings.ts`).mode, 'all');
  assert.equal(pick(changed, `${S}/tests/helpers/real-site.ts`).mode, 'all');
  assert.equal(selectTests({ changed: [changed], event: 'push' }).mode, 'all');
});

test('a deleted test file is not run, and the tests that read test files are', () => {
  const removed = selectTests({ changed: [`${S}/tests/lib/gone.test.ts`], exists: () => false });
  assert.deepEqual(removed.files, [...TEST_FILE_READERS].sort());
});

test('the real tree: TEST_FILE_READERS names the tests that list the test files', () => {
  const stewardTests = path.join(repo, S, 'tests');
  const lists = fs
    .readdirSync(stewardTests, { recursive: true, encoding: 'utf8' })
    .map((file) => file.split(path.sep).join('/'))
    .filter((file) => file.endsWith('.test.ts'))
    .filter((file) => {
      const text = fs.readFileSync(path.join(stewardTests, file), 'utf8');
      return /globSync\('tests\/|const TESTS = path\.resolve\(|testSources\(\)/.test(text);
    })
    .map((file) => `tests/${file}`);
  assert.deepEqual(lists.sort(), [...TEST_FILE_READERS].sort());
});

test('the shared files and a push run the full suite, content beside them included', () => {
  for (const changed of ['package.json', 'package-lock.json', 'tsconfig.json', '.github/workflows/ci.yml', 'scripts/route-changes.sh', 'scripts/select-steward-tests.mjs']) {
    assert.equal(pick(changed).mode, 'all', changed);
    assert.equal(pick(changed, 'src/content/writing/post.md').mode, 'all', `${changed} with content`);
  }
  assert.equal(selectTests({ changed: ['src/content/writing/post.md'], event: 'push' }).mode, 'all');
  assert.equal(selectTests({ changed: [`${S}/reviews/_scorecard/2026-11-24.json`], event: 'push' }).mode, 'all');
});

test('a content or data change selects the tests that read that folder, and says why', () => {
  const content = pick('src/content/changelog/a-fix.md');
  assert.equal(content.mode, 'list');
  assert.deepEqual(content.files, readersOf('src/content/'));
  assert.ok(content.reasons.every((r) => r.includes('reads src/content/ (changed: src/content/changelog/a-fix.md)')), content.reasons.join('; '));
  assert.equal(content.reasons.length, content.files.length);
  assert.deepEqual(files('src/data/scorecard-runs.json'), readersOf('src/data/'));
  assert.ok(readersOf('src/content/').length > 0 && readersOf('src/data/').length > 0);
});

test('the real tree: a content change and a data change each run their readers', () => {
  assert.deepEqual(files('src/content/changelog/agent-reading-budget.md'), ['tests/activities/cspell-published.test.ts', 'tests/activities/dictionary.test.ts', 'tests/lib/fix-log-rules.test.ts']);
  assert.deepEqual(files('src/data/scorecard-runs.json'), ['tests/lib/agent-audit-checks.test.ts', 'tests/lib/scorecard-aggregate.test.ts']);
});

test('a site file Steward keeps a copy of selects the test that compares them', () => {
  for (const [test, sources] of Object.entries(RULE_COPY_READERS)) {
    assert.ok(fs.existsSync(path.join(repo, S, test)), `${test} exists`);
    for (const source of sources) {
      assert.ok(fs.existsSync(path.join(repo, source)), `${source} exists`);
      const picked = pick(source);
      assert.equal(picked.mode, 'list', source);
      assert.ok(picked.files.includes(test), `${source} selects ${test}`);
    }
  }
});

test('a file no rule names selects nothing', () => {
  for (const changed of ['src/pages/index.astro', 'lint/comment-allow-list.mjs', `${S}/README.md`, `${S}/CLAUDE.md`, `${S}/src/workflows/CLAUDE.md`]) {
    assert.equal(pick(changed).mode, 'none', changed);
  }
});

test('the real tree: SITE_READERS names the tests that read the real src/content/ and src/data/', () => {
  const stewardDir = path.join(repo, S);
  const importers = [];
  const spelled = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ts')) {
        const text = fs.readFileSync(full, 'utf8');
        const rel = path.relative(stewardDir, full).split(path.sep).join('/');
        if (/from '\.\.\/helpers\/real-site\.js'|import\('\.\.\/helpers\/real-site\.js'\)/.test(text)) importers.push(rel);
        if (/(?:\.\.\/){3,}src\/(?:content|data)\b/.test(text)) spelled.push(rel);
      }
    }
  };
  walk(path.join(stewardDir, 'tests'));
  assert.deepEqual(importers.sort(), Object.keys(SITE_READERS).sort());
  assert.deepEqual(spelled, [], 'a path to the real folders goes through tests/helpers/real-site.ts');
  for (const [test, folders] of Object.entries(SITE_READERS)) {
    assert.ok(fs.existsSync(path.join(stewardDir, test)), `${test} is in SITE_READERS and does not exist`);
    assert.ok(folders.length > 0 && folders.every((f) => SITE_FOLDERS.includes(f)), `${test} names a folder outside ${SITE_FOLDERS.join(', ')}`);
  }
});

test('the nightly scorecard pull request runs the readers of src/data/ and nothing else', () => {
  const archive = `${S}/reviews/_scorecard/2026-11-24.json`;
  const nightly = pick('src/data/scorecard-runs.json', archive);
  assert.equal(nightly.mode, 'list');
  assert.deepEqual(nightly.files, ['tests/lib/agent-audit-checks.test.ts', 'tests/lib/scorecard-aggregate.test.ts']);
  assert.ok(nightly.reasons.includes(`no test reads ${S}/reviews/_scorecard/ from disk (changed: ${archive})`), 'the log says why the archive adds nothing');
  assert.equal(pick(archive).mode, 'none');
  assert.equal(pick(`${S}/reviews/writing/x/latest.json`).mode, 'all');
  assert.equal(pick(archive, `${S}/src/rubrics/ai-tells.md`).mode, 'all');
});

test('the fixtures README alone selects the tests that read it, and beside another Steward file runs the full suite', () => {
  const selected = pick(FIXTURES_README);
  assert.equal(selected.mode, 'list');
  assert.deepEqual(selected.files, [...FIXTURES_README_READERS].sort());
  for (const test of FIXTURES_README_READERS) assert.ok(fs.existsSync(path.join(repo, S, test)), `${test} exists`);
  assert.equal(pick(FIXTURES_README, `${S}/src/lib/findings.ts`).mode, 'all');
});

test('the Dockerfile runs the real-Chrome test and the start command test, and a lint setting or console.cmd runs nothing', () => {
  assert.deepEqual(files(DOCKERFILE), [CHROME, DOCKERFILE_START].sort());
  for (const test of [CHROME, DOCKERFILE_START]) assert.ok(fs.existsSync(path.join(repo, S, test)), `${test} exists`);
  for (const changed of UNTESTED_FILES) {
    assert.ok(fs.existsSync(path.join(repo, changed)), `${changed} exists`);
    assert.equal(pick(changed).mode, 'none', changed);
  }
  assert.equal(pick(`${S}/lint/no-history-comments.mjs`).mode, 'none');
  assert.deepEqual(files(DOCKERFILE, 'src/data/scorecard-runs.json'), [CHROME, DOCKERFILE_START, ...readersOf('src/data/')].sort());
});

test('the command line prints the glob, a list or an empty line, and reads standard input', () => {
  const run = (input, ...args) => execFileSync('node', ['scripts/select-steward-tests.mjs', ...args], { cwd: repo, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
  assert.equal(run('', `${S}/src/lib/findings.ts`), `${FULL_GLOB}\n`);
  assert.equal(run(`${S}/README.md\r\nsrc/pages/index.astro\r\n`), '\n');
  assert.equal(run('', '--event', 'push', 'src/data/scorecard-runs.json'), `${FULL_GLOB}\n`);
  assert.equal(run('src/data/scorecard-runs.json\n'), `${readersOf('src/data/').join(' ')}\n`);
  assert.equal(run('', DOCKERFILE), `${[CHROME, DOCKERFILE_START].sort().join(' ')}\n`);
});
