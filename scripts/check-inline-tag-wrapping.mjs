import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const src = join(root, 'src');

const INLINE = 'a|code|strong|em|abbr|span';

const OPENS = new RegExp(`^<(?:${INLINE})[\\s>]`);
const CLOSES = new RegExp(`</(?:${INLINE})>$`);
const TAG_ONLY = new RegExp(`^<[^>]*>$`);

/**
 * @param {string} dir
 * @returns {string[]}
 */
function astroFiles(dir) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...astroFiles(full));
    else if (entry.name.endsWith('.astro')) found.push(full);
  }
  return found;
}

/**
 * @param {string} match
 */
const blank = (match) => '\n'.repeat(match.split('\n').length - 1);

/**
 * @param {string} text
 */
export function templateOf(text) {
  return text
    .replace(/^---[\s\S]*?\n---\n/, blank)
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, blank)
    .replace(/<!--[\s\S]*?-->/g, blank)
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/g, blank);
}

/**
 * @param {string} text
 * @returns {{ line: number, previous: string, current: string }[]}
 */
export function findOffences(text) {
  const lines = templateOf(text.replace(/\r\n/g, '\n')).split('\n');
  const found = [];

  for (let i = 1; i < lines.length; i += 1) {
    const previous = lines[i - 1].trim();
    const current = lines[i].trim();
    if (!previous || !current) continue;

    const previousIsText = !'>{(}'.includes(previous.at(-1) ?? '');
    const currentIsText = !'<{()}'.includes(current[0] ?? '');

    const glueBefore = OPENS.test(current) && previousIsText;
    const glueAfter = CLOSES.test(previous) && !TAG_ONLY.test(previous) && currentIsText;

    if (glueBefore || glueAfter) found.push({ line: i + 1, previous, current });
  }

  return found;
}

/**
 * @param {string} [dir]
 * @returns {{ file: string, line: number, previous: string, current: string }[]}
 */
export function scanTree(dir = src) {
  const found = [];
  for (const file of astroFiles(dir).sort()) {
    const where = relative(root, file).split(sep).join('/');
    for (const offence of findOffences(readFileSync(file, 'utf8'))) found.push({ file: where, ...offence });
  }
  return found;
}

function main() {
  const found = scanTree();
  for (const { file, line, previous, current } of found) {
    console.error(`${file}:${line}\n    ${previous}\n    ${current}\n`);
  }
  const offences = found.length;

  if (offences > 0) {
    console.error(
      `check-inline-tag-wrapping: ${offences} line break(s) sit against an inline tag and will lose ` +
        `their space in the built HTML. Keep the tag and the text beside it on one source line.`
    );
    process.exit(1);
  }

  console.log('check-inline-tag-wrapping: no line break sits against an inline tag.');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
