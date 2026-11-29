/**
 * Merge a page's present aria tree into its committed golden, keeping every golden line that still
 * matches. Strings in, string out: the browser half is the merge mode of
 * tests/a11y/aria-snapshot.spec.ts, and the command is scripts/update-golden.mjs.
 *
 * Playwright's `--update-snapshots` writes a golden from its own rendering of the page, which
 * replaces hand-written patterns with today's values and turns other numbers into `\d+`. Here the
 * page is only ever read as plain text, so no pattern is written that a person did not write.
 *
 * A golden line still matches a page line when the role is equal, both have children or neither
 * does, the line's attributes are all on the page's line, and the name and value are each equal text
 * or a `/pattern/` that matches. Three looser forms Playwright accepts are kept too, and counted,
 * because they check less than the whole line: no name or an attribute left out, no value where the
 * page has one, and `text: ""`.
 *
 * Old and new lines are paired by a weighted longest common subsequence that ignores indentation.
 * The result follows the page's lines and indentation.
 */

import yaml from 'js-yaml';

// `role`, an optional "name" or /name/, then any [attributes].
const KEY = /^(\S+)(?: ("(?:[^"\\]|\\.)*"|\/.*\/))?((?: \[[^\]]*\])*)$/;

// Strictest first. A line is counted, and paired, by the loosest form it needs.
const WEIGHT = { exact: 100, pattern: 90, 'omitted-part': 70, 'no-value': 60, 'empty-text': 50 };

/** @param {string} text */
const isSlashed = text => text.length > 1 && text.startsWith('/') && text.endsWith('/');

/**
 * @param {string} line One line of a golden or of a page tree.
 * @param {boolean} fromPage A page's tree is literal throughout: a name such as `/audit/` is the
 *   link's text, not a pattern, although Playwright renders it unquoted.
 */
function parseLine(line, fromPage) {
  const body = line.trim();
  const fail = () => new Error(`merge-aria-golden: cannot read the line ${JSON.stringify(body)}`);
  if (!body.startsWith('- ') || body.startsWith('- /children:')) throw fail();

  const item = /** @type {any[]} */ (yaml.load(body, { schema: yaml.FAILSAFE_SCHEMA }))[0];
  const kids = body.endsWith(':');
  let key = item;
  let value;
  if (typeof item !== 'string') {
    [[key, value]] = Object.entries(item);
    if (kids) value = undefined;
  }

  const indent = line.length - line.trimStart().length;
  // A property line, `/url: x`.
  if (key.startsWith('/')) return { body, indent, kids, role: key, name: undefined, attributes: [], value };

  const match = KEY.exec(key);
  if (!match) throw fail();
  const [, role, rawName, rawAttributes] = match;
  const attributes = rawAttributes.match(/\[[^\]]*\]/g) ?? [];
  let name;
  if (rawName?.startsWith('"')) name = { text: JSON.parse(rawName), pattern: false };
  else if (rawName) name = fromPage ? { text: rawName, pattern: false } : { text: rawName.slice(1, -1), pattern: true };

  return { body, indent, kids, role, name, attributes, value };
}

/** Unanchored and without flags, as Playwright applies a golden's pattern. */
function patternMatches(source, text) {
  try {
    return new RegExp(source).test(text);
  } catch {
    return false;
  }
}

/** The name and the `[attributes]`: what a golden line may leave out, but never add. */
function compareHead(old, page) {
  const onPage = page.attributes;
  if (!old.attributes.every(attribute => onPage.includes(attribute))) return null;
  const name = old.name ? compareName(old.name, page.name) : page.name ? 'omitted-part' : 'exact';
  if (name === null) return null;
  return old.attributes.length < onPage.length ? loosest(name, 'omitted-part') : name;
}

const loosest = (a, b) => (WEIGHT[a] <= WEIGHT[b] ? a : b);

/** @returns {'exact' | 'pattern' | null} */
function compareName(old, page) {
  if (!page) return null;
  if (old.pattern) return patternMatches(old.text, page.text) ? 'pattern' : null;
  return old.text === page.text ? 'exact' : null;
}

/**
 * How an old line matches a page line, or null when it does not.
 *
 * @returns {keyof typeof WEIGHT | null}
 */
function compare(old, page) {
  if (old.role !== page.role || old.kids !== page.kids) return null;
  const head = compareHead(old, page);
  if (!head) return null;
  const value = compareValue(old, page);
  return value && loosest(head, value);
}

/** @returns {keyof typeof WEIGHT | null} */
function compareValue(old, page) {
  if (old.value === page.value) return 'exact';
  if (old.value === undefined) return old.role.startsWith('/') ? null : 'no-value';
  if (page.value === undefined) return null;
  if (isSlashed(old.value) && patternMatches(old.value.slice(1, -1), page.value)) return 'pattern';
  return old.role === 'text' && old.value === '' ? 'empty-text' : null;
}

/** A page line as it is written into a golden: a name Playwright left unquoted would read back as a pattern. */
function written(line, parsed) {
  const name = parsed.name?.text;
  if (!name || !isSlashed(name)) return line;
  return line.replace(` ${name}`, ` ${JSON.stringify(name)}`);
}

/** @param {string} text */
const lines = text => text.split(/\r?\n/).filter(line => line.trim() !== '');

/**
 * @param {string} golden The committed golden, with either line ending.
 * @param {string} tree What `locator.ariaSnapshot()` returns for the page, pruned as the test prunes it.
 * @returns {{ text: string, changed: boolean, added: string[], removed: string[], slashed: string[],
 *   loose: { omittedPart: number, noValue: number, emptyText: number } }}
 *   `text` is `golden` itself when no line changed, and otherwise LF text that keeps the golden's
 *   final newline, or its absence. `slashed` holds the written lines whose value Playwright will
 *   read as a pattern: a value, unlike a name, cannot be quoted into plain text.
 */
export function mergeAriaGolden(golden, tree) {
  const oldLines = lines(golden).map(line => parseLine(line, false));
  const pageSource = lines(tree);
  const page = pageSource.map(line => parseLine(line, true));

  // Equal depth breaks a tie between two old lines that both match.
  const weigh = (i, j) => {
    const kind = compare(oldLines[i], page[j]);
    if (!kind) return 0;
    return WEIGHT[kind] * 100 + (oldLines[i].indent === page[j].indent ? 1 : 0);
  };
  const best = Array.from({ length: oldLines.length + 1 }, () => new Array(page.length + 1).fill(0));
  for (let i = oldLines.length - 1; i >= 0; i--) {
    for (let j = page.length - 1; j >= 0; j--) {
      const weight = weigh(i, j);
      best[i][j] = Math.max(best[i + 1][j], best[i][j + 1], weight ? best[i + 1][j + 1] + weight : 0);
    }
  }

  const out = [];
  const added = [];
  const removed = [];
  const slashed = [];
  const loose = { omittedPart: 0, noValue: 0, emptyText: 0 };
  let i = 0;
  let j = 0;
  while (j < page.length) {
    const weight = i < oldLines.length ? weigh(i, j) : 0;
    if (weight && best[i][j] === best[i + 1][j + 1] + weight) {
      const kind = compare(oldLines[i], page[j]);
      if (kind === 'omitted-part') loose.omittedPart++;
      if (kind === 'no-value') loose.noValue++;
      if (kind === 'empty-text') loose.emptyText++;
      out.push(' '.repeat(page[j].indent) + oldLines[i].body);
      i++;
      j++;
    } else if (i < oldLines.length && best[i][j] === best[i + 1][j]) {
      removed.push(oldLines[i].body);
      i++;
    } else {
      const line = written(pageSource[j], page[j]);
      out.push(line);
      added.push(line.trim());
      if (page[j].value !== undefined && isSlashed(page[j].value)) slashed.push(line.trim());
      j++;
    }
  }
  for (; i < oldLines.length; i++) removed.push(oldLines[i].body);

  const changed = out.join('\n') !== lines(golden).join('\n');
  const finalNewline = /\n$/.test(golden) ? '\n' : '';
  return { text: changed ? out.join('\n') + finalNewline : golden, changed, added, removed, slashed, loose };
}
