import fs from 'node:fs';
import path from 'node:path';
import { CORE_SCHEMA, loadAll, mergeTag, timestampTag } from 'js-yaml';
import { ENTRIES_DIR } from './fix-metadata.mjs';

const READ_SCHEMA = CORE_SCHEMA.withTags(timestampTag, mergeTag);

function splitFrontmatter(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return null;
  return { data: loadAll(m[1], { schema: READ_SCHEMA })[0] ?? {}, body: m[2] };
}

export function readEntries(dir = ENTRIES_DIR) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .map((f) => {
      const text = fs.readFileSync(path.join(dir, f), 'utf8').replace(/\r\n/g, '\n');
      const parsed = splitFrontmatter(text);
      return { file: f, text, key: parsed?.data?.key, data: parsed?.data ?? {}, body: parsed?.body ?? '' };
    });
}
