import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readTimes, wholeFiles } from './shard-record.mjs';
import { ALL_TESTS, selectedFiles, shardCount } from './shard-tests.mjs';
import { KEPT_TIMES, readSavedTimes, secondsEstimator } from './test-seconds.mjs';

export function addTimes(saved, measured, existing) {
  const added = new Map(saved);
  for (const { file, seconds } of measured) {
    added.set(file, [...(added.get(file) ?? []), Math.round(seconds * 10) / 10].slice(-KEPT_TIMES));
  }
  return new Map([...existing].sort().filter((file) => added.has(file)).map((file) => [file, added.get(file)]));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [folder, target] = process.argv.slice(2);
  const measured = fs.globSync('**/shard-*.jsonl', { cwd: folder }).flatMap((found) => wholeFiles(readTimes(path.join(folder, found))));
  if (measured.length === 0) {
    console.log('No test file ran, so the saved times stay as they are.');
  } else {
    const suite = selectedFiles(ALL_TESTS);
    const times = addTimes(readSavedTimes(target), measured, suite);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `${JSON.stringify({ files: Object.fromEntries(times) })}\n`);
    const shards = shardCount(suite, times, secondsEstimator({ saved: times, chrome: false }));
    console.log(`${measured.length} file times added. ${times.size} of ${suite.length} files have one. The next runs take ${shards} shards.`);
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `shards=${shards}\n`);
  }
}
