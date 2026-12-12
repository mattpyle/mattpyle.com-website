import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { SUPPRESSION_FILES, countSuppressions, raisedCounts } from '../../scripts/check-suppression-counts.mjs';

const SCRIPT = fileURLToPath(new URL('../../scripts/check-suppression-counts.mjs', import.meta.url));

/** @param {Record<string, number>[]} files */
const suppressions = (...files) =>
  JSON.stringify(
    Object.fromEntries(
      files.map((rules, index) => [
        `file${index}.js`,
        Object.fromEntries(Object.entries(rules).map(([rule, count]) => [rule, { count }])),
      ]),
    ),
  );
const one = (count) => ({ 'a-rule': count });

const ESLINT = SUPPRESSION_FILES[0];
const STEWARD_STYLELINT = SUPPRESSION_FILES[3];
const allEmpty = Object.fromEntries(SUPPRESSION_FILES.map((file) => [file, '{}']));

/**
 * @param {Record<string, string>} atBase
 * @param {Record<string, string | null>} atHead
 */
function check(atBase, atHead, ref = 'HEAD') {
  const dir = mkdtempSync(join(tmpdir(), 'suppression-counts-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  const write = (files) => {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      if (text === null) rmSync(join(dir, file), { force: true });
      else writeFileSync(join(dir, file), text);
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
    write(Object.fromEntries(Object.entries(allEmpty).filter(([file]) => !(file in atBase))));
    write(atHead);
    mkdirSync(join(dir, 'scripts'));
    copyFileSync(SCRIPT, join(dir, 'scripts/check-suppression-counts.mjs'));
    return spawnSync(process.execPath, ['scripts/check-suppression-counts.mjs', ref], { cwd: dir, encoding: 'utf8' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a count is the sum of each rule across the files, and a missing file counts nothing', () => {
  assert.deepEqual(countSuppressions(suppressions({ a: 3, b: 1 }, { a: 4 })), { a: 7, b: 1 });
  assert.deepEqual(countSuppressions('{}'), {});
  assert.deepEqual(countSuppressions(null), {});
});

test('a raised rule is reported with the file, the rule and both counts', () => {
  const base = Object.fromEntries(SUPPRESSION_FILES.map((file) => [file, { a: 10, b: 10 }]));
  assert.deepEqual(raisedCounts(base, { ...base, [ESLINT]: { a: 10, b: 11 } }), [
    `${ESLINT}: b: 10 at the base, 11 now`,
  ]);
});

test('a rule that falls does not pay for a rule that rises', () => {
  const base = Object.fromEntries(SUPPRESSION_FILES.map((file) => [file, { a: 10, b: 10 }]));
  assert.deepEqual(raisedCounts(base, { ...base, [ESLINT]: { a: 5, b: 11 } }), [
    `${ESLINT}: b: 10 at the base, 11 now`,
  ]);
});

test('a new rule in a file counts from zero', () => {
  const base = Object.fromEntries(SUPPRESSION_FILES.map((file) => [file, { a: 10 }]));
  assert.deepEqual(raisedCounts(base, { ...base, [ESLINT]: { a: 10, c: 1 } }), [`${ESLINT}: c: 0 at the base, 1 now`]);
});

test('a lowered or unchanged count is not reported', () => {
  const base = Object.fromEntries(SUPPRESSION_FILES.map((file) => [file, { a: 10 }]));
  assert.deepEqual(raisedCounts(base, { ...base, [ESLINT]: { a: 9 } }), []);
  assert.deepEqual(raisedCounts(base, base), []);
});

test('a raised baseline fails the command and names the file', () => {
  const result = check({ [ESLINT]: suppressions(one(5)) }, { [ESLINT]: suppressions(one(6)) });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, new RegExp(`${ESLINT}: a-rule: 5 at the base, 6 now`));
});

test('a lowered baseline passes', () => {
  const result = check({ [ESLINT]: suppressions(one(5)) }, { [ESLINT]: suppressions(one(4)) });
  assert.equal(result.status, 0, result.stderr);
});

test('an unchanged baseline passes', () => {
  const result = check({ [ESLINT]: suppressions(one(5)) }, { [ESLINT]: suppressions(one(5)) });
  assert.equal(result.status, 0, result.stderr);
});

test('a file that did not exist at the base fails when it holds a count', () => {
  const result = check({ [ESLINT]: suppressions(one(5)) }, { [STEWARD_STYLELINT]: suppressions(one(1)) });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, new RegExp(`${STEWARD_STYLELINT}: a-rule: 0 at the base, 1 now`));
});

test('a tree with no suppression left passes and prints its totals', () => {
  const result = check(allEmpty, {});
  assert.equal(result.status, 0, result.stderr);
  for (const file of SUPPRESSION_FILES) assert.ok(result.stdout.includes(`${file}: 0 at the base, 0 now`), file);
});

test('a base that git cannot read fails and names the ref', () => {
  const result = check(allEmpty, {}, 'no-such-ref');
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /cannot read the base no-such-ref/);
});

test('a count added to an empty base is reported as raised', () => {
  const result = check(allEmpty, { [ESLINT]: suppressions(one(1)) });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, new RegExp(`${ESLINT}: a-rule: 0 at the base, 1 now`));
});

test('a listed suppression file that is missing fails and is named', () => {
  const result = check(allEmpty, { [STEWARD_STYLELINT]: null });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, new RegExp(`missing: ${STEWARD_STYLELINT}`));
});
