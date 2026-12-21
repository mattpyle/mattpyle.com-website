import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const STEWARD_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ALL_TESTS = 'tests/**/*.test.ts';

const expand = (pattern, root) => fs.globSync(pattern, { cwd: root }).map((file) => file.split(path.sep).join('/'));

export function readWeights(env = process.env) {
  const weights = JSON.parse(fs.readFileSync(path.join(STEWARD_DIR, 'test-weights.json'), 'utf8'));
  return env.STEWARD_CHROME_TESTS === '1' ? { ...weights, seconds: { ...weights.seconds, ...weights.chromeSeconds } } : weights;
}

export const unmapped = (files, weights) => files.filter((file) => weights.seconds[file] === undefined);

const weightOf = (file, weights) => weights.seconds[file] ?? weights.defaultSeconds;

export const heaviestFirst = (files, weights) =>
  [...files].sort((a, b) => weightOf(b, weights) - weightOf(a, weights) || (a < b ? -1 : 1));

export function assignShards(files, weights, count) {
  const shards = Array.from({ length: count }, () => ({ total: 0, files: [] }));
  for (const file of heaviestFirst(files, weights)) {
    const lightest = shards.reduce((best, next) => (next.total < best.total ? next : best));
    lightest.files.push(file);
    lightest.total += weightOf(file, weights);
  }
  return shards.map((shard) => shard.files.sort());
}

export function shardOf(selection, shard, count, root = STEWARD_DIR) {
  if (!Number.isInteger(count) || !Number.isInteger(shard) || shard < 1 || shard > count) {
    throw new Error(`No shard ${shard} of ${count}.`);
  }
  const all = expand(ALL_TESTS, root);
  const wanted = new Set(selection.flatMap((entry) => (entry.includes('*') ? expand(entry, root) : [entry])));
  const unknown = [...wanted].filter((file) => !all.includes(file));
  if (unknown.length > 0) throw new Error(`Not a test file under ${root}: ${unknown.join(', ')}`);
  return assignShards(all, readWeights(), count)[shard - 1].filter((file) => wanted.has(file));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [shard, count, ...selection] = process.argv.slice(2);
  const files = shardOf(selection.join(' ').split(/\s+/).filter(Boolean), Number(shard), Number(count));
  const missing = unmapped(files, readWeights());
  if (missing.length > 0) {
    const note = `Not in agents/steward/test-weights.json, run at the default weight in shard ${shard}: ${missing.join(', ')}`;
    console.error(note);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${note}\n`);
  }
  console.log(files.join(' '));
}
