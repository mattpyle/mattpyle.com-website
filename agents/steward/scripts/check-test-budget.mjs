import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { RUNNER } from './run-tests.mjs';
import { BUDGET_FILE, STEWARD_DIR } from './test-seconds.mjs';

export const rerunArguments = (file, timesFile) => [RUNNER, `--times=${timesFile}`, file];

export function readTimes(file) {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export const wholeFiles = (times) => times.filter((time) => time.name === undefined);

export function limitFor(budget, file, name) {
  const [usual, measured] = name === undefined ? [budget.fileSeconds, budget.slowFiles[file]] : [budget.budgetSeconds, budget.slow[file]?.[name]];
  return measured === undefined ? usual : Math.max(usual, measured * budget.listedFactor);
}

export function overBudget(times, budget) {
  const worst = new Map();
  for (const time of times) {
    const key = JSON.stringify([time.file, time.name]);
    if (!worst.has(key) || worst.get(key).seconds < time.seconds) worst.set(key, time);
  }
  return [...worst.values()]
    .map((time) => ({ ...time, limit: limitFor(budget, time.file, time.name) }))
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
    : `Make it faster, or list it in agents/steward/${BUDGET_FILE} with its measured time.`;

const seconds = (value) => (value === null ? 'no time' : `${value.toFixed(1)} s`);

function main(timesFile) {
  const budget = JSON.parse(fs.readFileSync(path.join(STEWARD_DIR, BUDGET_FILE), 'utf8'));
  const times = readTimes(timesFile);
  if (times.length === 0) throw new Error(`${timesFile} holds no test time, so the budget cannot be checked.`);
  const first = overBudget(times, budget);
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
