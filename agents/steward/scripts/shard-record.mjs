import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function writeList(folder, name, files) {
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, `${name}.txt`), [`${name} ${files.length}`, ...[...files].sort(), ''].join('\n'));
}

export function readTimes(file) {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export const wholeFiles = (times) => times.filter((time) => time.name === undefined);

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [folder, shard] = process.argv.slice(2);
  const timesFile = path.join(folder, `shard-${shard}.jsonl`);
  const ran = fs.existsSync(timesFile) ? wholeFiles(readTimes(timesFile)).map((time) => time.file) : [];
  writeList(folder, 'ran', ran);
  console.log(`Shard ${shard} ran ${ran.length} test files.`);
}
