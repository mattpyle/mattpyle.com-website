import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readRecords } from './check-shard-coverage.mjs';
import { ALL_TESTS, selectedFiles } from './shard-tests.mjs';
import { KEPT_TIMES, readSavedTimes } from './test-seconds.mjs';

export function addTimes(saved, measured, existing) {
  const files = {};
  for (const file of [...existing].sort()) {
    const added = measured.filter((time) => time.file === file).map((time) => Math.round(time.seconds * 10) / 10);
    const times = [...(saved.get(file) ?? []), ...added].slice(-KEPT_TIMES);
    if (times.length > 0) files[file] = times;
  }
  return { files };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [folder, target] = process.argv.slice(2);
  const measured = [...readRecords(folder).values()].flat();
  if (measured.length === 0) throw new Error(`${folder} holds no file time, so the saved times are left as they were.`);
  const times = addTimes(readSavedTimes(target), measured, selectedFiles(ALL_TESTS));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify(times)}\n`);
  console.log(`${measured.length} file times added; ${Object.keys(times.files).length} files now have one.`);
}
