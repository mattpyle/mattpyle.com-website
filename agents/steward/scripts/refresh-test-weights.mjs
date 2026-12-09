import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readTimes } from './check-test-budget.mjs';
import { ALL_TESTS, STEWARD_DIR } from './shard-tests.mjs';

const LOAD_SECONDS = 1.5;
export const WANTED_RUNS = 10;
export const LOOKBACK_RUNS = 100;

export function gatherTimes(runIds, download, wanted = WANTED_RUNS) {
  const perFile = new Map();
  let measured = 0;
  for (const id of runIds) {
    if (measured >= wanted) break;
    const totals = download(id);
    if (!totals) continue;
    for (const [file, total] of totals) perFile.set(file, [...(perFile.get(file) ?? []), total]);
    measured += 1;
  }
  return { perFile, measured };
}

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

export function weighFiles(files, perFile, weights) {
  return Object.fromEntries(
    files.map((file) => [
      file,
      perFile.has(file) ? Math.round(median(perFile.get(file)) + LOAD_SECONDS) : (weights.seconds[file] ?? weights.defaultSeconds),
    ]),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const branch = process.argv[2] ?? 'master';
  const gh = (...args) => execFileSync('gh', args, { cwd: STEWARD_DIR, encoding: 'utf8' });
  const runs = JSON.parse(
    gh('run', 'list', '--workflow', 'ci.yml', '--branch', branch, '--status', 'success', '--limit', String(LOOKBACK_RUNS), '--json', 'databaseId'),
  );
  const download = (databaseId) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-test-times-'));
    try {
      gh('run', 'download', String(databaseId), '--pattern', 'steward-test-times-*', '--dir', dir);
    } catch {
      return null;
    }
    const totals = new Map();
    for (const found of fs.globSync('**/*.jsonl', { cwd: dir })) {
      for (const { file, seconds } of readTimes(path.join(dir, found))) totals.set(file, (totals.get(file) ?? 0) + seconds);
    }
    return totals.size > 0 ? totals : null;
  };
  const { perFile, measured } = gatherTimes(runs.map((run) => run.databaseId), download);
  if (measured === 0) throw new Error(`None of the last ${runs.length} runs of ${branch} holds test times, so the weights are left as they were.`);

  const target = path.join(STEWARD_DIR, 'test-weights.json');
  const weights = JSON.parse(fs.readFileSync(target, 'utf8'));
  const files = fs.globSync(ALL_TESTS, { cwd: STEWARD_DIR }).map((file) => file.split(path.sep).join('/')).sort();
  fs.writeFileSync(target, `${JSON.stringify({ defaultSeconds: weights.defaultSeconds, seconds: weighFiles(files, perFile, weights) }, null, 2)}
`);
  console.log(`test-weights.json: ${files.length} files, from ${measured} runs of ${branch}.`);
}
