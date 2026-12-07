// hazard: keep this module free of top-level side effects; builds and tests import it.

import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const CONTENT_EXTENSION = /\.(?:md|mdx)$/i;

/** @param {string} directory */
function contentFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return contentFiles(path);
    return entry.isFile() && CONTENT_EXTENSION.test(entry.name) ? [path] : [];
  });
}

/**
 * @param {string} source
 * @param {string} field
 */
function frontmatterDate(source, field) {
  return source.match(
    new RegExp(`^${field}:\\s*["']?(\\d{4}-\\d{2}-\\d{2})["']?\\s*(?:#.*)?$`, 'm')
  )?.[1];
}

/**
 * @param {string} source
 * @param {string} field
 * @param {string} where
 */
function frontmatterString(source, field, where) {
  const line = source.match(new RegExp(`^${field}:(?:[ \\t]+(.*))?$`, 'm'));
  if (!line) return undefined;

  const value = (line[1] ?? '').replace(/\s+$/, '');

  const quoted = value.match(/^"((?:[^"\\]|\\.)*)"$/);
  if (quoted) return quoted[1].replace(/\\(.)/g, '$1');

  const single = value.match(/^'((?:[^']|'')*)'$/);
  if (single) return single[1].replace(/''/g, "'");

  const bare = value.replace(/\s+#.*$/, '').replace(/\s+$/, '');
  if (bare !== '' && !/^["'|>[{&*!%@`]/.test(bare) && !/:\s/.test(bare)) return bare;

  throw new Error(`${where}: "${field}" is present but this reader cannot read its value — ${value || '(empty)'}`);
}

/** @param {string} source */
function frontmatter(source) {
  return source.match(/^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1] ?? '';
}

/**
 * @param {string} directory
 * @returns {Map<string, { draft: boolean, lastmod: string, title: string | undefined, date: string | undefined }>}
 */
export function readWritingMetadata(directory) {
  return new Map(contentFiles(directory).map((path) => {
    const where = relative(directory, path);
    const source = frontmatter(readFileSync(path, 'utf8'));
    const draft = /^draft:\s*["']?true["']?\s*(?:#.*)?$/m.test(source);
    const date = frontmatterDate(source, 'date');
    const updated = frontmatterDate(source, 'updated');
    const title = frontmatterString(source, 'title', where);

    if (!date && !draft) {
      throw new Error(`${where}: published writing requires a date field`);
    }

    const slug = where
      .split(sep).join('/')
      .replace(CONTENT_EXTENSION, '');

    return [slug, { draft, lastmod: updated ?? date ?? '', title, date }];
  }));
}
