// hazard: keep this module free of top-level side effects; builds and tests import it.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ENTRIES_DIR = join(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..'), 'src/content/fixes');

function frontmatterValue(block, name) {
  const match = block.match(new RegExp(`^${name}:[ \t]*(.*)$`, 'm'));
  if (!match) return undefined;
  const raw = match[1].trim();
  const quoted = raw.match(/^"(.*)"$/) ?? raw.match(/^'(.*)'$/);
  return quoted ? quoted[1] : raw;
}

function firstOpened(block) {
  const list = block.match(/^changes:[ \t]*\n((?:[ \t]+.*(?:\n|$))*)/m)?.[1] ?? '';
  const match = list.match(/^[ \t]+(?:- )?opened:[ \t]*(.*)$/m);
  if (!match) return undefined;
  const raw = match[1].trim();
  const quoted = raw.match(/^"(.*)"$/) ?? raw.match(/^'(.*)'$/);
  return quoted ? quoted[1] : raw;
}

/**
 * @param {string} [directory]
 * @returns {Map<string, { draft: boolean, lastmod: string, key: string }>}
 */
export function readFixMetadata(directory = ENTRIES_DIR) {
  const metadata = new Map();
  const files = existsSync(directory) ? readdirSync(directory).filter((f) => f.endsWith('.md')) : [];
  for (const file of files) {
    const text = readFileSync(join(directory, file), 'utf8').replace(/\r\n/g, '\n');
    const block = text.match(/^---\n([\s\S]*?)\n---(?:\n|$)/)?.[1] ?? '';
    const key = frontmatterValue(block, 'key');
    if (key === undefined || key === '') throw new Error(`${file}: a fix needs a key`);
    const slug = frontmatterValue(block, 'slug');
    if (slug === undefined || slug === '') {
      throw new Error(`${file}: a fix needs a slug before its page can be listed`);
    }
    const verifiedRaw = frontmatterValue(block, 'verified');
    const dated = verifiedRaw === undefined || verifiedRaw === '' ? firstOpened(block) : verifiedRaw;
    if (dated === undefined) throw new Error(`${file}: a fix needs "verified" or the "opened" time of its first change`);
    const verified = new Date(dated);
    if (Number.isNaN(verified.getTime())) {
      throw new Error(`${file}: ${verifiedRaw ? '"verified"' : '"opened"'} is not a date`);
    }
    if (metadata.has(slug)) throw new Error(`${file}: slug "${slug}" is used twice`);
    const day = (date) => date.toLocaleDateString('en-CA', { timeZone: 'America/Vancouver' });
    const updatedRaw = frontmatterValue(block, 'updated');
    const updated = updatedRaw ? new Date(updatedRaw) : null;
    if (updated && Number.isNaN(updated.getTime())) throw new Error(`${file}: "updated" is not a date`);
    const lastmod = [day(verified), ...(updated ? [updated.toISOString().slice(0, 10)] : [])].sort().at(-1);
    metadata.set(slug, { draft: false, lastmod, key });
  }
  return metadata;
}
