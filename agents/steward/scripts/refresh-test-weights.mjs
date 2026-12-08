import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readTimes } from './check-test-budget.mjs';
import { ALL_TESTS, STEWARD_DIR } from './shard-tests.mjs';

const LOAD_SECONDS = 1.5;
const branch = process.argv[2] ?? 'master';
const gh = (...args) => execFileSync('gh', args, { cwd: STEWARD_DIR, encoding: 'utf8' });

const runs = JSON.parse(
  gh('run', 'list', '--workflow', 'ci.yml', '--branch', branch, '--status', 'success', '--limit', '10', '--json', 'databaseId'),
);

const perFile = new Map();
let measured = 0;
for (const { databaseId } of runs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-test-times-'));
  try {
    gh('run', 'download', String(databaseId), '--pattern', 'steward-test-times-*', '--dir', dir);
  } catch {
    console.warn(`Run ${databaseId} holds no test times.`);
    continue;
  }
  const totals = new Map();
  for (const found of fs.globSync('**/*.jsonl', { cwd: dir })) {
    for (const { file, seconds } of readTimes(path.join(dir, found))) totals.set(file, (totals.get(file) ?? 0) + seconds);
  }
  for (const [file, total] of totals) perFile.set(file, [...(perFile.get(file) ?? []), total]);
  measured += 1;
}
if (measured === 0) throw new Error('No run holds test times, so the weights are left as they were.');

const target = path.join(STEWARD_DIR, 'test-weights.json');
const weights = JSON.parse(fs.readFileSync(target, 'utf8'));
const files = fs.globSync(ALL_TESTS, { cwd: STEWARD_DIR }).map((file) => file.split(path.sep).join('/')).sort();
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const seconds = Object.fromEntries(
  files.map((file) => [
    file,
    perFile.has(file) ? Math.round(median(perFile.get(file)) + LOAD_SECONDS) : (weights.seconds[file] ?? weights.defaultSeconds),
  ]),
);
fs.writeFileSync(target, `${JSON.stringify({ defaultSeconds: weights.defaultSeconds, seconds }, null, 2)}\n`);
console.log(`test-weights.json: ${files.length} files, from ${measured} runs of ${branch}.`);
