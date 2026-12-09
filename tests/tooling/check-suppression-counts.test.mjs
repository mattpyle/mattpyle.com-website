import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { SUPPRESSION_FILES, countSuppressions, raisedCounts } from '../../scripts/check-suppression-counts.mjs';

const SCRIPT = fileURLToPath(new URL('../../scripts/check-suppression-counts.mjs', import.meta.url));

/** @param {...number} counts */
const suppressions = (...counts) =>
  JSON.stringify(Object.fromEntries(counts.map((count, index) => [`file${index}.js`, { 'a-rule': { count } }])));

const ESLINT = SUPPRESSION_FILES[0];
const STEWARD_STYLELINT = SUPPRESSION_FILES[3];

/**
 * @param {Record<string, string>} atBase
 * @param {Record<string, string>} atHead
 */
function check(atBase, atHead) {
  const dir = mkdtempSync(join(tmpdir(), 'suppression-counts-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  const write = (files) => {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), text);
    }
  };
  try {
    git('init', '-q');
    git('config', 'user.email', 'a@example.com');
    git('config', 'user.name', 'A');
    git('config', 'commit.gpgsign', 'false');
    write(atBase);
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', 'base');
    write(atHead);
    mkdirSync(join(dir, 'scripts'));
    copyFileSync(SCRIPT, join(dir, 'scripts/check-suppression-counts.mjs'));
    return spawnSync(process.execPath, ['scripts/check-suppression-counts.mjs', 'HEAD'], { cwd: dir, encoding: 'utf8' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a count is the sum of every rule in every file, and a missing file counts nothing', () => {
  assert.equal(countSuppressions(suppressions(3, 4)), 7);
  assert.equal(countSuppressions('{}'), 0);
  assert.equal(countSuppressions(null), 0);
});

test('a raised count is reported with the file and both counts', () => {
  const base = Object.fromEntries(SUPPRESSION_FILES.map((file) => [file, 10]));
  assert.deepEqual(raisedCounts(base, { ...base, [ESLINT]: 11 }), [`${ESLINT}: 10 at the base, 11 now`]);
});

test('a lowered or unchanged count is not reported', () => {
  const base = Object.fromEntries(SUPPRESSION_FILES.map((file) => [file, 10]));
  assert.deepEqual(raisedCounts(base, { ...base, [ESLINT]: 9 }), []);
  assert.deepEqual(raisedCounts(base, base), []);
});

test('a raised baseline fails the command and names the file', () => {
  const result = check({ [ESLINT]: suppressions(5) }, { [ESLINT]: suppressions(6) });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, new RegExp(`${ESLINT}: 5 at the base, 6 now`));
});

test('a lowered baseline passes', () => {
  const result = check({ [ESLINT]: suppressions(5) }, { [ESLINT]: suppressions(4) });
  assert.equal(result.status, 0, result.stderr);
});

test('an unchanged baseline passes', () => {
  const result = check({ [ESLINT]: suppressions(5) }, { [ESLINT]: suppressions(5) });
  assert.equal(result.status, 0, result.stderr);
});

test('a file that did not exist at the base fails when it holds a count', () => {
  const result = check({ [ESLINT]: suppressions(5) }, { [STEWARD_STYLELINT]: suppressions(1) });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, new RegExp(`${STEWARD_STYLELINT}: 0 at the base, 1 now`));
});

test('a base with no count at all fails instead of comparing nothing', () => {
  const result = check({ 'README.md': 'x' }, { [ESLINT]: suppressions(1) });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /nothing was compared/);
});
