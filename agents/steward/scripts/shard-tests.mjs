import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeList } from './shard-record.mjs';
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

export function shardCount(files, saved, secondsOf) {
  const known = files.filter((file) => saved.has(file)).length;
  let count = USUAL_SHARDS;
  while (known * 2 >= files.length && count < MOST_SHARDS) {
    const seconds = projectedSeconds(assignShards(files, secondsOf, count), secondsOf);
    const oneMore = projectedSeconds(assignShards(files, secondsOf, count + 1), secondsOf);
    if (seconds <= SLOW_SHARD_SECONDS || seconds - oneMore <= WORTH_A_SHARD_SECONDS) break;
    count += 1;
  }
  return count;
}

export function shardOf(selected, shard, count, secondsOf) {
  if (!Number.isInteger(count) || !Number.isInteger(shard) || shard < 1 || shard > count) {
    throw new Error(`No shard ${shard} of ${count}.`);
  }
  return assignShards(selected, secondsOf, count)[shard - 1];
}

function describe(shard, files, saved) {
  const estimated = files.filter((file) => !saved.has(file));
  if (estimated.length === 0) return `Steward shard ${shard}: ${files.length} files, each with a saved time.`;
  const names = estimated.slice(0, NAMED_IN_SUMMARY).join(', ');
  const rest = estimated.length > NAMED_IN_SUMMARY ? ` and ${estimated.length - NAMED_IN_SUMMARY} more` : '';
  return `Steward shard ${shard}: ${files.length} files. ${estimated.length} have no saved time and take an estimate: ${names}${rest}.`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [shard, count, folder] = process.argv.slice(2);
  const { STEWARD_TESTS, STEWARD_TIMES_FILE, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = process.env;
  const saved = readSavedTimes(STEWARD_TIMES_FILE);
  const selected = selectedFiles(STEWARD_TESTS);
  const files = shardOf(selected, Number(shard), Number(count), secondsEstimator({ saved }));
  writeList(folder, 'selected', selected);
  const summary = describe(shard, files, saved);
  console.log(summary);
  if (GITHUB_STEP_SUMMARY) fs.appendFileSync(GITHUB_STEP_SUMMARY, `${summary}\n`);
  const outputs = `tests=${files.join(' ')}\ncount=${files.length}\n`;
  if (GITHUB_OUTPUT) fs.appendFileSync(GITHUB_OUTPUT, outputs);
  else process.stdout.write(outputs);
}
