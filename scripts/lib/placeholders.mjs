import { existsSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { readWritingMetadata } from './writing-metadata.mjs';

export const PLACEHOLDER_MARKER = 'REPLACE:';

const FRONTMATTER_VALUE = new RegExp(`^(?:([A-Za-z_][\\w-]*):)?\\s*(?:-\\s+)?(?:[|>][+-]?\\s*)?["']?${PLACEHOLDER_MARKER}`);
const COMMENT = new RegExp(`<!--\\s*${PLACEHOLDER_MARKER}`);
const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
const INLINE_CODE = /(`+)[\s\S]*?\1/g;

/**
 * @param {string} source
 * @returns {Array<{ line: number, what: string }>}
 */
export function findPlaceholders(source) {
  const lines = source.split(/\r?\n/);
  const found = [];

  let index = 0;
  if (/^---\s*$/.test(lines[0] ?? '')) {
    let field = 'frontmatter';
    for (index = 1; index < lines.length && !/^---\s*$/.test(lines[index]); index++) {
      const key = lines[index].match(/^([A-Za-z_][\w-]*):/)?.[1];
      if (key) field = key;
      if (FRONTMATTER_VALUE.test(lines[index])) found.push({ line: index + 1, what: field });
    }
    index++;
  }

  /** @type {string | null} */
  let fence = null;
  for (; index < lines.length; index++) {
    const marker = lines[index].match(FENCE)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      continue;
    }
    if (marker) {
      fence = marker;
      continue;
    }
    if (COMMENT.test(lines[index].replace(INLINE_CODE, ''))) found.push({ line: index + 1, what: 'the body' });
  }

  return found;
}

/**
 * @param {string} directory
 * @param {string} slug
 */
function entryPath(directory, slug) {
  const path = ['.md', '.mdx'].map((extension) => join(directory, slug + extension)).find(existsSync);
  if (!path) throw new Error(`${slug}: no .md or .mdx file for this entry under ${directory}`);
  return path;
}

/**
 * @param {{ root: string, directories: string[] }} options
 * @returns {string[]}
 */
export function findPublishedPlaceholders({ root, directories }) {
  const failures = [];
  let published = 0;
  for (const directory of directories) {
    for (const [slug, { draft }] of readWritingMetadata(directory)) {
      if (draft) continue;
      published += 1;
      const path = entryPath(directory, slug);
      const file = relative(root, path).split(sep).join('/');
      for (const { line, what } of findPlaceholders(readFileSync(path, 'utf8'))) {
        const fix = what === 'the body'
          ? 'Delete the comment'
          : `Write the ${what}`;
        failures.push(
          `${file}:${line}: ${what} still holds the scaffold placeholder "${PLACEHOLDER_MARKER}". ${fix}, or set draft: true.`
        );
      }
    }
  }
  if (published === 0) {
    failures.push(`no published entry under ${directories.map((directory) => relative(root, directory).split(sep).join('/')).join(', ')}, so nothing was checked`);
  }
  return failures;
}
