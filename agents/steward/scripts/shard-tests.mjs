import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { STEWARD_DIR, heaviestFirst, readSavedTimes, secondsEstimator } from './test-seconds.mjs';

export const ALL_TESTS = 'tests/**/*.test.ts';
export const FILES_AT_ONCE = 4;
export const USUAL_SHARDS = 4;
export const MOST_SHARDS = 6;
export const SLOW_SHARD_SECONDS = 75;
export const WORTH_A_SHARD_SECONDS = 5;

const NAMED_IN_SUMMARY = 20;

const expand = (pattern, root) => fs.globSync(pattern, { cwd: root }).map((file) => file.split(path.sep).join('/'));

export function selectedFiles(selection, root = STEWARD_DIR) {
  const all = new Set(expand(ALL_TESTS, root));
  const entries = selection.split(/\s+/).filter(Boolean);
  const wanted = new Set();
  for (const entry of entries) {
    const files = entry.includes('*') ? expand(entry, root) : [entry];
    if (files.length === 0) throw new Error(`No test file under ${root} matches ${entry}`);
    for (const file of files) wanted.add(file);
  }
  const unknown = [...wanted].filter((file) => !all.has(file));
  if (unknown.length > 0) throw new Error(`Not a test file under ${root}: ${unknown.join(', ')}`);
  return [...wanted].sort();
}

const lightest = (loads) => loads.indexOf(Math.min(...loads));

export function assignShards(files, secondsOf, count) {
  const shards = Array.from({ length: count }, () => []);
  const loads = Array(count).fill(0);
  for (const file of heaviestFirst(files, secondsOf)) {
    const shard = lightest(loads);
    shards[shard].push(file);
    loads[shard] += secondsOf(file);
  }
  return shards;
}

export function projectedSeconds(shards, secondsOf) {
  return Math.max(
    ...shards.map((files) => {
      const queues = Array(FILES_AT_ONCE).fill(0);
      for (const file of files) queues[lightest(queues)] += secondsOf(file);
      return Math.max(...queues);
    }),
  );
}

export function planShards(files, secondsOf, mayGrow) {
  let shards = assignShards(files, secondsOf, Math.min(USUAL_SHARDS, files.length));
  while (mayGrow && shards.length >= USUAL_SHARDS && shards.length < Math.min(MOST_SHARDS, files.length)) {
    const seconds = projectedSeconds(shards, secondsOf);
    const more = assignShards(files, secondsOf, shards.length + 1);
    if (seconds <= SLOW_SHARD_SECONDS || seconds - projectedSeconds(more, secondsOf) <= WORTH_A_SHARD_SECONDS) break;
    shards = more;
  }
  return shards;
}

function describe(shards, files, saved, secondsOf) {
  const estimated = files.filter((file) => !saved.has(file));
  const plan = `Steward tests: ${files.length} files in ${shards.length} shards, the slowest projected at ${Math.round(projectedSeconds(shards, secondsOf))} s.`;
  if (estimated.length === 0) return `${plan} Every file has a saved time.`;
  const names = estimated.slice(0, NAMED_IN_SUMMARY).join(', ');
  const rest = estimated.length > NAMED_IN_SUMMARY ? ` and ${estimated.length - NAMED_IN_SUMMARY} more` : '';
  return `${plan} ${estimated.length} have no saved time and take an estimate: ${names}${rest}.`;
}

export function splitOutputs(selection, { saved, splitId, chrome, root = STEWARD_DIR }) {
  if (!selection.trim()) return { outputs: { split: 'empty' }, summary: 'Steward tests: no test file is selected.' };
  const files = selectedFiles(selection, root);
  const secondsOf = secondsEstimator({ saved, chrome, root });
  const mostlyKnown = files.filter((file) => saved.has(file)).length * 2 >= files.length;
  const shards = planShards(files, secondsOf, mostlyKnown);
  const include = shards.map((tests, index) => ({ shard: index + 1, count: tests.length, tests: tests.join(' ') }));
  return {
    outputs: { split: 'shards', split_id: splitId, shard_count: String(shards.length), shards: JSON.stringify(include) },
    summary: describe(shards, files, saved, secondsOf),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { STEWARD_TESTS, STEWARD_TIMES_FILE, GITHUB_RUN_ATTEMPT = '1', GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = process.env;
  if (STEWARD_TESTS === undefined) throw new Error('STEWARD_TESTS is not set, so there is no selection to split.');
  const { outputs, summary } = splitOutputs(STEWARD_TESTS, { saved: readSavedTimes(STEWARD_TIMES_FILE), splitId: GITHUB_RUN_ATTEMPT });
  console.log(summary);
  if (GITHUB_STEP_SUMMARY) fs.appendFileSync(GITHUB_STEP_SUMMARY, `${summary}\n`);
  const lines = Object.entries(outputs).map(([name, value]) => `${name}=${value}\n`).join('');
  if (GITHUB_OUTPUT) fs.appendFileSync(GITHUB_OUTPUT, lines);
  else process.stdout.write(lines);
}
