import { posix } from 'node:path';

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const CODE_SPAN = /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g;

const INLINE_IMAGE =
  /!\[(?:[^\]\[\\]|\\.|\[(?:[^\]\[\\]|\\.)*\])*\]\(\s*(<[^<>\n]*>|(?:[^\s()\\]|\\.|\([^\s()]*\))+)(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*\)/dg;
const REFERENCE_IMAGE = /!\[((?:[^\]\[\\]|\\.)*)\](?:\[((?:[^\]\[\\]|\\.)*)\])?(?!\()/g;
const DEFINITION = /^ {0,3}\[((?:[^\]\[\\]|\\.)+)\]:[ \t]*(<[^<>\n]*>|\S+)/dgm;
const HTML_IMAGE = /<img\b(?:[^>"']|"[^"]*"|'[^']*')*?\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)')/dgi;

/**
 * @param {string} body
 * @returns {Array<[number, number]>}
 */
function codeRanges(body) {
  /** @type {Array<[number, number]>} */
  const ranges = [];
  /** @type {{ char: string, length: number, start: number } | null} */
  let fence = null;
  let textStart = 0;
  let offset = 0;

  /**
   * @param {number} start
   * @param {number} end
   */
  const scanText = (start, end) => {
    const text = body.slice(start, end);
    for (const match of text.matchAll(CODE_SPAN)) {
      ranges.push([start + match.index, start + match.index + match[0].length]);
    }
  };

  for (const line of body.split('\n')) {
    const lineEnd = offset + line.length;
    const fenceMatch = FENCE.exec(line);
    if (fence) {
      if (
        fenceMatch &&
        fenceMatch[1][0] === fence.char &&
        fenceMatch[1].length >= fence.length &&
        line.slice(fenceMatch[0].length).trim() === ''
      ) {
        ranges.push([fence.start, lineEnd]);
        fence = null;
        textStart = lineEnd;
      }
    } else if (fenceMatch) {
      scanText(textStart, offset);
      fence = { char: fenceMatch[1][0], length: fenceMatch[1].length, start: offset };
    }
    offset = lineEnd + 1;
  }
  if (fence) ranges.push([fence.start, body.length]);
  else scanText(textStart, body.length);

  return ranges;
}

/** @param {string} label */
function normaliseLabel(label) {
  return label.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * @param {string} target
 */
export function isRelativeTarget(target) {
  if (target === '') return false;
  if (target.startsWith('/') || target.startsWith('#')) return false;
  return !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(target);
}

/**
 * @typedef {object} ImageTarget
 * @property {number} start
 * @property {number} end
 * @property {string} target
 * @property {'inline' | 'reference' | 'html'} kind
 * @property {number} line
 */

/**
 * @param {string} body
 * @returns {ImageTarget[]}
 */
export function findImageTargets(body) {
  const ranges = codeRanges(body);
  /** @param {number} index */
  const inCode = (index) => ranges.some(([start, end]) => index >= start && index < end);

  /** @type {ImageTarget[]} */
  const found = [];
  /**
   * @param {[number, number]} span
   * @param {ImageTarget['kind']} kind
   */
  const add = ([start, end], kind) => {
    let target = body.slice(start, end);
    if (kind !== 'html' && target.startsWith('<') && target.endsWith('>')) {
      start += 1;
      end -= 1;
      target = target.slice(1, -1);
    }
    found.push({ start, end, target, kind, line: body.slice(0, start).split('\n').length });
  };

  for (const match of body.matchAll(INLINE_IMAGE)) {
    if (inCode(match.index)) continue;
    add(/** @type {[number, number]} */ (match.indices?.[1]), 'inline');
  }

  const labels = new Set();
  for (const match of body.matchAll(REFERENCE_IMAGE)) {
    if (inCode(match.index)) continue;
    labels.add(normaliseLabel(match[2] ? match[2] : match[1]));
  }
  if (labels.size > 0) {
    for (const match of body.matchAll(DEFINITION)) {
      if (inCode(match.index) || !labels.has(normaliseLabel(match[1]))) continue;
      add(/** @type {[number, number]} */ (match.indices?.[2]), 'reference');
    }
  }

  for (const match of body.matchAll(HTML_IMAGE)) {
    if (inCode(match.index)) continue;
    const span = match.indices?.[1] ?? match.indices?.[2];
    add(/** @type {[number, number]} */ (span), 'html');
  }

  return found.sort((a, b) => a.start - b.start);
}

/**
 * @param {string} filePath
 * @param {string} target
 */
export function sourcePathFor(filePath, target) {
  const clean = target.replace(/[?#].*$/, '');
  let decoded = clean;
  try {
    decoded = decodeURI(clean);
  } catch {
    // A stray `%` is a literal character in a file name, not an escape.
  }
  return posix.normalize(posix.join(posix.dirname(filePath.replaceAll('\\', '/')), decoded));
}

/**
 * @param {string} body
 * @param {object} options
 * @param {string | undefined} options.filePath
 * @param {(sourcePath: string) => string | undefined} options.lookup
 * @param {string} options.origin
 * @param {(problem: { target: string, line: number, sourcePath: string | null, filePath: string | undefined }) => void} [options.onUnresolved]
 * @returns {string}
 */
export function rewriteImagePaths(body, { filePath, lookup, origin, onUnresolved }) {
  const targets = findImageTargets(body).filter((image) => isRelativeTarget(image.target));
  if (targets.length === 0) return body;

  let out = '';
  let cursor = 0;
  for (const image of targets) {
    const sourcePath = filePath ? sourcePathFor(filePath, image.target) : null;
    const built = sourcePath ? lookup(sourcePath) : undefined;
    if (!built) {
      const problem = { target: image.target, line: image.line, sourcePath, filePath };
      if (!onUnresolved) {
        throw new Error(
          `markdown-images: ${filePath ?? 'an entry with no file path'} body line ${image.line}: ` +
            `image "${image.target}" has no built address` +
            (sourcePath ? ` (looked for ${sourcePath} among the images under src/assets)` : '') +
            '. Put the file in src/assets/ and reference it relative to the entry.'
        );
      }
      onUnresolved(problem);
      continue;
    }
    const url = `${origin}${encodeURI(built)}`;
    out += body.slice(cursor, image.start) + url;
    cursor = image.end;
  }
  return out + body.slice(cursor);
}
