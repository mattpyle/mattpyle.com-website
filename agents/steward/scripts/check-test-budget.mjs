import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { RUNNER } from './run-tests.mjs';
import { readTimes, wholeFiles } from './shard-record.mjs';
import { SLOW_TAG, STEWARD_DIR } from './test-seconds.mjs';

export const rerunArguments = (file, timesFile) => [RUNNER, `--times=${timesFile}`, file];

export const TEST_SECONDS = 10;
export const FILE_SECONDS = 30;
export const SLOW_SECONDS = 40;

const isSlow = ({ name }) => name?.endsWith(SLOW_TAG) ?? false;

export function overBudget(times) {
  const slowFiles = new Set(times.filter(isSlow).map((time) => time.file));
  const limitFor = (time) => {
    if (time.name === undefined) return slowFiles.has(time.file) ? SLOW_SECONDS : FILE_SECONDS;
    return isSlow(time) ? SLOW_SECONDS : TEST_SECONDS;
  };
  const worst = new Map();
  for (const time of times) {
    const key = JSON.stringify([time.file, time.name]);
    if (!worst.has(key) || worst.get(key).seconds < time.seconds) worst.set(key, time);
  }
  return [...worst.values()]
    .map((time) => ({ ...time, limit: limitFor(time) }))
    .filter((time) => time.seconds > time.limit);
}

export function confirmBreaches(breaches, runAlone) {
  const confirmed = [];
  for (const file of new Set(breaches.map((breach) => breach.file))) {
    const { passed, times } = runAlone(file);
    for (const breach of breaches.filter((each) => each.file === file)) {
      const again = times.filter((time) => time.name === breach.name).map((time) => time.seconds);
      const alone = again.length > 0 ? Math.max(...again) : null;
      if (!passed || alone === null || alone > breach.limit) confirmed.push({ ...breach, alone });
    }
  }
  return confirmed;
}

function runFileAlone(file) {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'steward-budget-')), 'times.jsonl');
  const run = spawnSync(process.execPath, rerunArguments(file, out), { cwd: STEWARD_DIR, stdio: 'inherit' });
  return { passed: run.status === 0, times: fs.existsSync(out) ? readTimes(out) : [] };
}

const subject = ({ file, name }) => (name === undefined ? `The whole file ${file}` : `"${name}" in ${file}`);

const advice = ({ name }) =>
  name === undefined
    ? 'Split it into shorter files, because one file cannot be shared between shards.'
    : `Make it faster, or end its title with ${SLOW_TAG} for a limit of ${SLOW_SECONDS} s.`;

const seconds = (value) => (value === null ? 'no time' : `${value.toFixed(1)} s`);

function main(timesFile) {
  const times = readTimes(timesFile);
  if (times.length === 0) throw new Error(`${timesFile} holds no test time, so the budget cannot be checked.`);
  const first = overBudget(times);
  for (const breach of first) {
    console.log(`Over budget: ${subject(breach)} took ${seconds(breach.seconds)}, limit ${seconds(breach.limit)}. Running the file again alone.`);
  }
  const confirmed = confirmBreaches(first, runFileAlone);
  for (const breach of confirmed) {
    console.log(
      `::error file=agents/steward/${breach.file}::${subject(breach)} took ${seconds(breach.seconds)}, then ${seconds(breach.alone)} alone. ` +
        `Its limit is ${seconds(breach.limit)}. ${advice(breach)}`,
    );
  }
  const files = wholeFiles(times).length;
  console.log(`${times.length - files} test times and ${files} file times checked: ${first.length} over budget on the first run, ${confirmed.length} confirmed.`);
  if (confirmed.length > 0) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv[2]);
