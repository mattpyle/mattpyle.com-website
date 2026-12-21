import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readTimes, wholeFiles } from './check-test-budget.mjs';
import { selectedFiles } from './shard-tests.mjs';

export function readRecords(folder) {
  const records = new Map();
  for (const found of fs.globSync('**/shard-*.jsonl', { cwd: folder })) {
    const shard = Number(path.basename(found).match(/^shard-(\d+)\.jsonl$/)?.[1]);
    records.set(shard, wholeFiles(readTimes(path.join(folder, found))));
  }
  return records;
}

export function coverageProblems(selected, records, shardCount) {
  const problems = [];
  for (let shard = 1; shard <= shardCount; shard += 1) {
    if (!records.has(shard)) problems.push(`Shard ${shard} of ${shardCount} left no record of the files it ran.`);
  }
  const ranIn = new Map();
  for (const [shard, files] of records) {
    for (const { file } of files) ranIn.set(file, [...(ranIn.get(file) ?? []), shard]);
  }
  for (const file of selected) {
    const shards = ranIn.get(file) ?? [];
    if (shards.length === 0) problems.push(`${file} was selected and ran in no shard.`);
    if (shards.length > 1) problems.push(`${file} ran ${shards.length} times, in shards ${shards.sort().join(' and ')}.`);
  }
  for (const file of ranIn.keys()) {
    if (!selected.includes(file)) problems.push(`${file} ran and was not selected.`);
  }
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [folder, shardCount] = process.argv.slice(2);
  if (!(Number(shardCount) > 0)) throw new Error('Name the folder of shard records and the number of shards.');
  const selected = selectedFiles(process.env.STEWARD_TESTS ?? '');
  if (selected.length === 0) throw new Error('STEWARD_TESTS selects no file, so there is nothing to compare.');
  const problems = coverageProblems(selected, readRecords(folder), Number(shardCount));
  for (const problem of problems) console.log(`::error::${problem}`);
  console.log(`${selected.length} selected test files compared with what ${shardCount} shards ran, on Node ${process.version}: ${problems.length} problems.`);
  if (problems.length > 0) process.exitCode = 1;
}
