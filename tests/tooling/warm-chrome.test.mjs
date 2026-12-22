import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { findBash } from '../helpers/bash.mjs';

const repo = fileURLToPath(new URL('../..', import.meta.url));

function machine() {
  const temp = mkdtempSync(join(tmpdir(), 'warm-chrome-'));
  const chrome = join(temp, 'chrome');
  mkdirSync(chrome);
  writeFileSync(join(chrome, 'a file'), 'x');
  const run = (...args) =>
    execFileSync(findBash(), [join(repo, 'scripts/warm-chrome.sh'), ...args], {
      env: { ...process.env, RUNNER_TEMP: temp },
      encoding: 'utf8',
    });
  return { chrome, run, log: join(temp, 'warm-chrome.txt') };
}

test("the warm read of Chrome's files reports what it read", () => {
  const { chrome, run, log } = machine();
  writeFileSync(log, run('read', chrome));
  assert.match(run('report'), /^warm: read \d+ MB in \d+ s\n$/);
});

test('a warm read that fails, or never ended, is a warning and not an error', () => {
  const { chrome, run, log } = machine();
  assert.match(run('report'), /^::warning::.*never started/);
  writeFileSync(log, run('read', join(chrome, 'missing')));
  assert.match(run('report'), /^::warning::.*could not read/);
});

test('a Steward shard starts the warm read before its set-up and reports it before its tests, only with Chrome on', () => {
  const { jobs } = parse(readFileSync(join(repo, '.github/workflows/ci.yml'), 'utf8'));
  const steps = jobs['steward-tests'].steps;
  const at = (/** @type {(step: any) => boolean} */ match) => steps.findIndex(match);
  const start = at((step) => step.run === 'bash scripts/warm-chrome.sh start');
  const report = at((step) => step.run === 'bash scripts/warm-chrome.sh report');
  const node = at((step) => step.uses?.startsWith('actions/setup-node'));
  const tests = at((step) => step.run?.includes('scripts/run-tests.mjs'));
  assert.ok(start > 0 && start < node, 'the read starts right after the checkout');
  assert.ok(report > node && report < tests, 'the report comes before the tests');
  for (const step of [steps[start], steps[report]]) assert.equal(step.if, "needs.changes.outputs.browser == 'true'");
});
