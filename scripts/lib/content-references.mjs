import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

const CONTENT_EXTENSION = /\.(?:md|mdx)$/i;

const SCALAR_FIELD =
  /^([A-Za-z_][\w-]*):[ \t]+(?:"([^"]*)"|'([^']*)'|(.*?))[ \t]*(?:[ \t]#.*)?$/;

const RELATIVE_PATH = /^\.{1,2}\//;

/** @param {string} directory */
function contentFiles(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return contentFiles(path);
    return entry.isFile() && CONTENT_EXTENSION.test(entry.name) ? [path] : [];
  });
}

/** @param {string} source */
function frontmatterLines(source) {
  const block = source.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  return block === undefined ? [] : block.split(/\r?\n/);
}

/**
 * @param {string} root
 * @param {string} absolute
 */
function display(root, absolute) {
  return relative(root, absolute).split(sep).join('/');
}

/**
 * @param {string} root
 * @param {string} absolute
 * @returns {string | null}
 */
function realCasedPath(root, absolute) {
  const segments = relative(root, absolute).split(sep).filter(Boolean);
  let current = root;

  for (const segment of segments) {
    if (segment === '..') return null;

    let names;
    try {
      names = readdirSync(current);
    } catch {
      return null;
    }

    // hazard: match the exact name first; a case-sensitive disk can hold both spellings.
    const match = names.includes(segment)
      ? segment
      : names.find((name) => name.toLowerCase() === segment.toLowerCase());
    if (match === undefined) return null;
    current = join(current, match);
  }
  return current;
}

/**
 * @param {{ root: string, contentRoot: string }} where
 * @returns {string[]}
 */
export function findBrokenContentReferences({ root, contentRoot }) {
  const failures = [];
  const files = contentFiles(contentRoot);
  let checked = 0;

  if (files.length === 0) {
    return [`no .md or .mdx file under ${display(root, contentRoot)}, so no reference was checked`];
  }

  for (const file of files) {
    const lines = frontmatterLines(readFileSync(file, 'utf8'));

    lines.forEach((line, index) => {
      const match = SCALAR_FIELD.exec(line);
      if (!match) return;

      const [, field, doubleQuoted, singleQuoted, bare] = match;
      const value = doubleQuoted ?? singleQuoted ?? bare ?? '';
      if (!RELATIVE_PATH.test(value)) return;
      checked += 1;

      const absolute = resolve(dirname(file), value);
      const cased = realCasedPath(root, absolute);
      const at = `${display(root, file)}:${index + 2}`;

      if (cased === null) {
        failures.push(
          `${at}  ${field}: ${value}\n` +
          `    no such file — looked for ${display(root, absolute)}`
        );
        return;
      }

      if (cased !== absolute) {
        failures.push(
          `${at}  ${field}: ${value}\n` +
          `    wrong case — the file on disk is ${display(root, cased)}\n` +
          `    this resolves on Windows and macOS and fails the Linux build on Vercel`
        );
      }
    });
  }

  if (checked === 0) {
    failures.push(`no relative frontmatter path in ${files.length} file(s) under ${display(root, contentRoot)}, so no reference was checked`);
  }

  return failures;
}
