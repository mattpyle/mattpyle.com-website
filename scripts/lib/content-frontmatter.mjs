// hazard: keep this module free of top-level side effects; builds and tests import it.

import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const CONTENT_EXTENSION = /\.(?:md|mdx)$/i;

function contentFiles(directory) {
  return readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) return contentFiles(path);
      return entry.isFile() && CONTENT_EXTENSION.test(entry.name) ? [path] : [];
    })
    .sort();
}

function quotedScalar(value) {
  const match = value.match(/^"((?:[^"\\]|\\.)*)"$/);
  return match ? match[1].replace(/\\(.)/g, '$1') : null;
}

function singleQuotedScalar(value) {
  const match = value.match(/^'((?:[^']|'')*)'$/);
  return match ? match[1].replace(/''/g, "'") : null;
}

function flowSequence(value, where) {
  if (!value.startsWith('[')) return null;
  if (!value.endsWith(']')) {
    throw new Error(`${where}: unterminated inline array — this reader does not support multi-line sequences`);
  }
  const inner = value.slice(1, -1).trim();
  if (inner === '') return [];
  return inner.split(',').map((item) => {
    const text = quotedScalar(item.trim()) ?? singleQuotedScalar(item.trim());
    if (text === null) {
      throw new Error(`${where}: inline array items must be quoted strings, got ${item.trim()}`);
    }
    return text;
  });
}

function scalar(value, where, name) {
  const quoted = quotedScalar(value) ?? singleQuotedScalar(value);
  if (quoted !== null) return quoted;
  if (value === 'true' || value === 'false') return value === 'true';
  if (/^["']/.test(value)) {
    throw new Error(`${where}: "${name}" opens a quote it does not close`);
  }
  if (/^[{&*!%@`]/.test(value)) {
    throw new Error(`${where}: "${name}" uses a YAML construct this reader does not support — ${value}`);
  }
  if (/:\s/.test(value)) {
    throw new Error(`${where}: "${name}" looks like an unquoted string containing a colon — quote it`);
  }
  return value;
}

function indentOf(line) {
  return line.match(/^[ \t]*/)[0];
}

function blockLines(lines, start) {
  let end = start;
  while (end < lines.length && (lines[end].trim() === '' || /^[ \t]/.test(lines[end]))) end += 1;
  return { body: lines.slice(start, end), end };
}

function dedent(body, where, name) {
  const first = body.find((line) => line.trim() !== '');
  if (first === undefined) return [];
  const indent = indentOf(first);
  return body.map((line) => {
    if (line.trim() === '') return '';
    if (!line.startsWith(indent)) {
      throw new Error(`${where}: "${name}" has a line indented less than the block it opens`);
    }
    return line.slice(indent.length);
  });
}

function fold(body) {
  let text = '';
  for (const [index, line] of body.entries()) {
    if (index === 0) {
      text = line;
      continue;
    }
    const previous = body[index - 1];
    if (line === '') {
      text += '\n';
      continue;
    }
    if (previous === '') {
      text += line;
      continue;
    }
    if (/^[ \t]/.test(line) || /^[ \t]/.test(previous)) {
      text += `\n${line}`;
      continue;
    }
    text += ` ${line}`;
  }
  return text;
}

/** @returns {{ value: string, end: number }} */
function blockScalar(indicator, lines, start, where, name) {
  const header = indicator.match(/^([|>])([+-]?)$/);
  if (!header) {
    throw new Error(`${where}: "${name}" uses a block scalar header this reader does not support — ${indicator}`);
  }
  const [, style, chomping] = header;
  const { body, end } = blockLines(lines, start);
  const content = dedent(body, where, name);
  const raw = `${style === '|' ? content.join('\n') : fold(content)}\n`;

  if (chomping === '+') return { value: raw, end };
  const stripped = raw.replace(/\n+$/, '');
  if (chomping === '-') return { value: stripped, end };
  return { value: stripped === '' ? '' : `${stripped}\n`, end };
}

/** @returns {{ value: Array<string | boolean>, end: number }} */
function blockSequence(lines, start, where, name) {
  const { body, end } = blockLines(lines, start);
  const content = dedent(body, where, name).filter((line) => line.trim() !== '');
  const value = content.map((line) => {
    const item = line.match(/^-(?:[ \t]+(.*))?$/);
    if (!item) {
      throw new Error(`${where}: "${name}" is a block sequence whose items must be scalars — ${line.trim()}`);
    }
    const text = (item[1] ?? '').replace(/\s+$/, '');
    if (text === '') {
      throw new Error(`${where}: "${name}" has a sequence item with no value`);
    }
    return scalar(text, where, name);
  });
  return { value, end };
}

/**
 * @param {string} source
 * @param {string} where
 * @returns {Record<string, string | Array<string | boolean> | boolean>}
 */
export function parseFrontmatter(source, where) {
  const block = source.match(/^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!block) throw new Error(`${where}: no frontmatter block`);

  /** @type {Record<string, string | Array<string | boolean> | boolean>} */
  const data = {};
  const lines = block[1].split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].replace(/\s+$/, '');
    if (line === '' || line.trimStart().startsWith('#')) continue;

    const at = `${where}:${index + 1}`;
    if (/^\s/.test(line)) {
      throw new Error(`${at}: indented line that follows no key — this reader does not support nested maps`);
    }

    const key = line.match(/^([A-Za-z_][A-Za-z0-9_]*):(?:\s+(.*))?$/);
    // hazard: throw on a line this reader cannot parse; a skipped field leaves content out of the generated digest.
    if (!key) throw new Error(`${at}: not a "key: value" line — ${line}`);

    const [, name, rawValue] = key;
    const value = (rawValue ?? '').trim();

    if (value.startsWith('|') || value.startsWith('>')) {
      const block = blockScalar(value, lines, index + 1, at, name);
      data[name] = block.value;
      index = block.end - 1;
      continue;
    }

    if (value === '') {
      const next = lines.slice(index + 1).find((candidate) => candidate.trim() !== '');
      if (next === undefined || !/^[ \t]/.test(next)) {
        throw new Error(`${at}: "${name}" has no value`);
      }
      if (!/^[ \t]*-(?:[ \t]|$)/.test(next)) {
        throw new Error(`${at}: "${name}" opens a nested map, which this reader does not support`);
      }
      const sequence = blockSequence(lines, index + 1, at, name);
      data[name] = sequence.value;
      index = sequence.end - 1;
      continue;
    }

    const inline = flowSequence(value, at);
    if (inline) {
      data[name] = inline;
      continue;
    }

    data[name] = scalar(value, at, name);
  }

  return data;
}

/**
 * @param {string} directory
 * @returns {Array<{ slug: string, data: Record<string, string | Array<string | boolean> | boolean> }>}
 */
export function readCollection(directory) {
  return contentFiles(directory).map((path) => {
    const slug = relative(directory, path).split(sep).join('/').replace(CONTENT_EXTENSION, '');
    return { slug, data: parseFrontmatter(readFileSync(path, 'utf8'), slug) };
  });
}
