import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compose } from 'node:stream';
import { finished } from 'node:stream/promises';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { FILES_AT_ONCE } from './shard-tests.mjs';
import { CHROME_FLAG, STEWARD_DIR, heaviestFirst, secondsEstimator } from './test-seconds.mjs';
import testTimesReporter from './test-times-reporter.mjs';

export const RUNNER = path.relative(STEWARD_DIR, fileURLToPath(import.meta.url)).split(path.sep).join('/');
export const RUN_OPTIONS = {
  execArgv: ['--import', 'tsx', '--import', './tests/helpers/no-real-credentials.ts'],
  concurrency: FILES_AT_ONCE,
  timeout: 60_000,
};

const slashed = (file) => file.split(path.sep).join('/');

export function filesToRun(patterns, secondsOf = secondsEstimator(), root = STEWARD_DIR) {
  if (patterns.length === 0) throw new Error('Name the test files to run, or a glob that matches them.');
  const files = new Set();
  for (const pattern of patterns) {
    const found = fs.globSync(slashed(pattern), { cwd: root }).map(slashed);
    if (found.length === 0) throw new Error(`No test file matches ${pattern}`);
    for (const file of heaviestFirst(found, secondsOf)) files.add(file);
  }
  return [...files];
}

export function isMissedChromeTest({ file, skip, todo }, { chrome = process.env[CHROME_FLAG] === '1', platform = process.platform } = {}) {
  if (!chrome || platform === 'win32' || !file || (skip === undefined && todo === undefined)) return false;
  return fs.readFileSync(file, 'utf8').includes(CHROME_FLAG);
}

async function runFiles(files, timesFile, signal) {
  let passed = false;
  const missed = [];
  const events = run({ ...RUN_OPTIONS, files, cwd: STEWARD_DIR, signal });
  events.on('test:summary', (summary) => {
    if (summary.file === undefined) passed = summary.success && summary.counts.tests > 0;
  });
  events.on('test:pass', (event) => {
    if (isMissedChromeTest(event)) missed.push(event);
  });
  const outputs = [compose(events, new spec())];
  outputs[0].pipe(process.stdout);
  if (timesFile) {
    outputs.push(compose(events, testTimesReporter).pipe(fs.createWriteStream(timesFile)));
  }
  await Promise.all(outputs.map((output) => finished(output)));
  for (const { name, file } of missed) console.error(`${CHROME_FLAG} is on, and "${name}" in ${path.relative(STEWARD_DIR, file)} did not run.`);
  return passed && missed.length === 0;
}

async function main(args) {
  const { values, positionals } = parseArgs({ args, options: { times: { type: 'string' } }, allowPositionals: true });
  const timesFile = values.times && path.resolve(values.times);
  process.chdir(STEWARD_DIR);
  const files = filesToRun(positionals);
  const { BUNDLE_FILE_ENV, compileWorkflows } = await import('./test-workflow-bundle.mjs');

  const stop = new AbortController();
  for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => stop.abort());
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-test-bundle-'));
  try {
    const bundleFile = path.join(folder, 'workflows.js');
    fs.writeFileSync(bundleFile, (await compileWorkflows()).code);
    process.env[BUNDLE_FILE_ENV] = bundleFile;
    if (!stop.signal.aborted && (await runFiles(files, timesFile, stop.signal))) process.exitCode = 0;
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = 1;
  await main(process.argv.slice(2)).catch((error) => console.error(error.message));
}
