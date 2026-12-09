import { FAILSAFE_SCHEMA, load } from 'js-yaml';

const KEY = /^(\S+)(?: ("(?:[^"\\]|\\.)*"|\/.*\/))?((?: \[[^\]]*\])*)$/;

const WEIGHT = {
  exact: 100,
  pattern: 90,
  'omitted-part': 70,
  'no-value': 60,
  'empty-text': 50,
};

/** @param {string} text */
const isSlashed = text => text.length > 1 && text.startsWith('/') && text.endsWith('/');

/**
 * @param {string} line
 * @param {boolean} fromPage
 */
function parseLine(line, fromPage) {
  const body = line.trim();
  const fail = () => new Error(`merge-aria-golden: cannot read the line ${JSON.stringify(body)}`);
  if (!body.startsWith('- ') || body.startsWith('- /children:')) throw fail();

  const item = /** @type {any[]} */ (load(body, { schema: FAILSAFE_SCHEMA }))[0];
  const kids = body.endsWith(':');
  let key = item;
  let value;
  if (typeof item !== 'string') {
    [[key, value]] = Object.entries(item);
    if (kids) value = undefined;
  }

  const indent = line.length - line.trimStart().length;
  if (key.startsWith('/'))
    return {
      body,
      indent,
      kids,
      role: key,
      name: undefined,
      attributes: [],
      value,
      key,
    };

  const match = KEY.exec(key);
  if (!match) throw fail();
  const [, role, rawName, rawAttributes] = match;
  const attributes = rawAttributes.match(/\[[^\]]*\]/g) ?? [];
  let name;
  if (rawName?.startsWith('"')) name = { text: JSON.parse(rawName), pattern: false };
  else if (rawName) name = fromPage ? { text: rawName, pattern: false } : { text: rawName.slice(1, -1), pattern: true };

  return { body, indent, kids, role, name, attributes, value, key };
}

// platform: Playwright applies a golden's pattern unanchored and without flags.
function patternMatches(source, text) {
  try {
    return new RegExp(source).test(text);
  } catch {
    return false;
  }
}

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

/** @returns {keyof typeof WEIGHT | null} */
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

function written(line, parsed) {
  const name = parsed.name?.text;
  if (!name || !isSlashed(name)) return line;
  return line.replace(` ${name}`, ` ${JSON.stringify(name)}`);
}

const without = (list, pool) => {
  const left = [...pool];
  return list.filter(line => {
    const at = left.indexOf(line);
    if (at < 0) return true;
    left.splice(at, 1);
    return false;
  });
};

/** @param {string} text */
const lines = text => text.split(/\r?\n/).filter(line => line.trim() !== '');

const VALUE_ROLES = new Set([
  'text',
  'paragraph',
  'listitem',
  'definition',
  'code',
  'time',
  'strong',
  'caption',
  'group',
  'blockquote',
  'status',
]);
const NAME_ROLES = new Set(['cell', 'row']);

const keyText = (key, role) =>
  key === role || /^[\w-]+(?: \[[^\]]*\])*$/.test(key) ? key : `'${key.replaceAll("'", "''")}'`;

/**
 * @param {ReturnType<typeof parseLine>} parsed
 * @param {boolean} fromPage
 * @returns {string | null}
 */
function stripLine(parsed, fromPage) {
  const { body, indent, kids, role, name, attributes, value, key } = parsed;
  const patterned = !fromPage && value !== undefined && isSlashed(value);
  const pad = ' '.repeat(indent);
  const colon = kids ? ':' : '';
  if (NAME_ROLES.has(role) && name && !name.pattern) {
    const head = role + attributes.map(attribute => ` ${attribute}`).join('');
    return `${pad}- ${head}${colon}${patterned ? ` ${value}` : ''}`;
  }
  if (VALUE_ROLES.has(role) && value !== undefined && !patterned) {
    return role === 'text' ? null : `${pad}- ${keyText(key, role)}${colon}`;
  }
  return pad + body;
}

/**
 * @param {string} text
 * @param {boolean} [fromPage]
 */
export function stripCopy(text, fromPage = false) {
  const parsed = lines(text).map(line => parseLine(line, fromPage));
  const out = parsed.map(line => ({
    indent: line.indent,
    kids: line.kids,
    text: stripLine(line, fromPage),
  }));
  for (let i = out.length - 1; i >= 0; i--) {
    const parent = out[i];
    if (!parent.kids || parent.text === null) continue;
    let hasChild = false;
    for (let j = i + 1; j < out.length && out[j].indent > parent.indent; j++) {
      if (out[j].text !== null) hasChild = true;
    }
    if (!hasChild) parent.text = parent.text.replace(/:$/, '');
  }
  return out
    .map(line => line.text)
    .filter(line => line !== null)
    .join('\n');
}

/**
 * @param {string} golden
 * @param {string} tree
 * @returns {{ text: string, changed: boolean, added: string[], removed: string[], slashed: string[], loose: { omittedPart: number, noValue: number, emptyText: number } }}
 */
export function mergeAriaGolden(golden, tree) {
  const oldLines = lines(golden).map(line => parseLine(line, false));
  const pageSource = lines(tree);
  const page = pageSource.map(line => parseLine(line, true));

  // hazard: keep the +1 for equal depth; it breaks a tie between two old lines that both match.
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
      i++;
    } else {
      const stripped = stripLine(page[j], true);
      if (stripped !== null) {
        const line = written(stripped, page[j]);
        out.push(line);
        if (page[j].value !== undefined && isSlashed(page[j].value) && stripped.trim() === page[j].body) {
          slashed.push(line.trim());
        }
      }
      j++;
    }
  }

  const merged = stripCopy(out.join('\n'));
  const before = lines(golden).map(line => line.trim());
  const after = lines(merged).map(line => line.trim());
  const added = without(after, before);
  const removed = without(before, after);

  const changed = merged !== lines(golden).join('\n');
  const finalNewline = /\n$/.test(golden) ? '\n' : '';
  return {
    text: changed ? merged + finalNewline : golden,
    changed,
    added,
    removed,
    slashed,
    loose,
  };
}
