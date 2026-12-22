import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const STEWARD_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BUDGET_FILE = 'test-budget.json';
export const KEPT_TIMES = 5;

const START_SECONDS = 1;
const SECONDS_PER_TEST = 0.3;
export const CHROME_FLAG = 'STEWARD_CHROME_TESTS';

const isTime = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;

export function readSavedTimes(file) {
  if (!file) return new Map();
  try {
    const { files } = JSON.parse(fs.readFileSync(file, 'utf8'));
    return new Map(
      Object.entries(files)
        .map(([name, times]) => [name, Array.isArray(times) ? times.filter(isTime) : []])
        .filter(([, times]) => times.length > 0),
    );
  } catch (error) {
    if (error.code !== 'ENOENT') console.error(`The saved test times in ${file} cannot be read: ${error.message}`);
    return new Map();
  }
}

export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function folderMeans(saved) {
  const folders = new Map();
  for (const [file, times] of saved) {
    const folder = path.posix.dirname(file);
    folders.set(folder, [...(folders.get(folder) ?? []), median(times)]);
  }
  return new Map([...folders].map(([folder, each]) => [folder, each.reduce((sum, time) => sum + time, 0) / each.length]));
}

export function secondsEstimator({ saved = new Map(), chrome = process.env[CHROME_FLAG] === '1', root = STEWARD_DIR } = {}) {
  const { slow } = JSON.parse(fs.readFileSync(path.join(STEWARD_DIR, BUDGET_FILE), 'utf8'));
  const means = folderMeans(saved);
  const known = new Map();
  const estimate = (file) => {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    const needsChrome = source.includes(CHROME_FLAG);
    const listed = needsChrome && !chrome ? 0 : Object.values(slow[file] ?? {}).reduce((sum, time) => sum + time, 0);
    const budgeted = listed > 0 ? listed + START_SECONDS : 0;
    if (saved.has(file)) return needsChrome ? Math.max(median(saved.get(file)), budgeted) : median(saved.get(file));
    const tests = (source.match(/^\s*(test|it)\(/gm) ?? []).length;
    return Math.max(budgeted, means.get(path.posix.dirname(file)) ?? START_SECONDS + tests * SECONDS_PER_TEST);
  };
  return (file) => {
    if (!known.has(file)) known.set(file, estimate(file));
    return known.get(file);
  };
}

export const heaviestFirst = (files, secondsOf) => [...files].sort((a, b) => secondsOf(b) - secondsOf(a) || (a < b ? -1 : 1));
