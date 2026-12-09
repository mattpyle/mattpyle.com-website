import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import postcss from 'postcss';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

/** @type {Record<string, string>} */
const FILE_EXEMPT = {};

/** @type {Record<string, string>} */
const RULE_EXEMPT = {};

const HOVER_MEDIA = /\(\s*hover\s*:\s*hover\s*\)/;

/**
 * @param {string} css
 * @returns {{ line: number, selector: string }[]}
 */
export function unguardedHoverRules(css) {
  /** @type {{ line: number, selector: string }[]} */
  const found = [];
  postcss.parse(css).walkRules((rule) => {
    if (!rule.selector.includes(':hover')) return;
    for (let parent = rule.parent; parent; parent = parent.parent) {
      if (parent.type !== 'atrule') continue;
      const at = /** @type {import('postcss').AtRule} */ (parent);
      if (at.name === 'media' && HOVER_MEDIA.test(at.params) && !/\bnot\b/.test(at.params)) return;
    }
    found.push({ line: rule.source?.start?.line ?? 0, selector: rule.selector.replace(/\s+/g, ' ') });
  });
  return found;
}

/**
 * @param {string} file
 * @param {string} source
 */
export function stylesOf(file, source) {
  if (file.endsWith('.css')) return source;
  const blank = (/** @type {string} */ text) => text.replace(/[^\n]/g, ' ');
  const masked = source.replace(/^---\n[\s\S]*?\n---/, blank).replace(/<!--[\s\S]*?-->/g, blank);
  let css = blank(masked);
  for (const match of masked.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)) {
    const start = match.index + match[0].indexOf('>') + 1;
    css = css.slice(0, start) + match[1] + css.slice(start + match[1].length);
  }
  return css;
}

function sourceFiles() {
  return readdirSync(`${ROOT}src`, { recursive: true, encoding: 'utf8' })
    .map((path) => `src/${path.replaceAll('\\', '/')}`)
    .filter((path) => path.endsWith('.astro') || path.endsWith('.css'))
    .sort();
}

test('every hover rule is inside @media (hover: hover)', () => {
  const files = sourceFiles();
  assert.ok(files.length > 30, 'the check found the site styles');
  /** @type {string[]} */
  const offences = [];
  const usedRules = new Set();
  const usedFiles = new Set();
  let guarded = 0;
  for (const file of files) {
    const css = stylesOf(file, readFileSync(`${ROOT}${file}`, 'utf8'));
    const bare = unguardedHoverRules(css);
    if (css.includes(':hover')) guarded += 1;
    for (const rule of bare) {
      const key = `${file}|${rule.selector}`;
      if (file in FILE_EXEMPT) usedFiles.add(file);
      else if (key in RULE_EXEMPT) usedRules.add(key);
      else offences.push(`${file}:${rule.line} ${rule.selector}`);
    }
  }
  assert.ok(guarded > 20, 'the check read hover rules, not empty style blocks');
  assert.deepEqual(
    offences,
    [],
    `hover rules outside @media (hover: hover). A touch device keeps :hover on the last element tapped, so wrap each rule in the media query:\n${offences.join('\n')}\n`,
  );
  for (const [key, reason] of [...Object.entries(FILE_EXEMPT), ...Object.entries(RULE_EXEMPT)]) {
    assert.ok(reason.trim().length > 0, `the exemption for ${key} needs a reason`);
    assert.ok(usedFiles.has(key) || usedRules.has(key), `the exemption for ${key} matches no bare hover rule. Remove it.`);
  }
});

test('the rule finder reads CSS, not text', () => {
  const css = [
    '/* a comment naming .ghost:hover { } is not a rule */',
    '.a::after { content: ":hover {"; }',
    '.bare:hover { color: red; }',
    '@media (hover: hover) { .ok:hover { color: red; } }',
    '@media (min-width: 600px) { .wide:hover { color: red; } }',
    '@media (min-width: 600px) and (hover: hover) { .both:hover { color: red; } }',
    '@media (hover: hover) { @supports (display: grid) { .deep:hover { color: red; } } }',
    '@media (hover: none) { .touch:hover { color: red; } }',
    '@media not (hover: hover) { .negated:hover { color: red; } }',
    '.row:hover .title,\n.row:active { color: red; }',
    '.pressed:active { color: red; }',
  ].join('\n');
  assert.deepEqual(unguardedHoverRules(css), [
    { line: 3, selector: '.bare:hover' },
    { line: 5, selector: '.wide:hover' },
    { line: 8, selector: '.touch:hover' },
    { line: 9, selector: '.negated:hover' },
    { line: 10, selector: '.row:hover .title, .row:active' },
  ]);
});

test('an .astro file gives its style block on its own lines', () => {
  const source = [
    '---',
    'const note = "<style> .front:hover { } </style>";',
    '---',
    '<!-- the <style> block below owns .comment:hover { } -->',
    '<p>text</p>',
    '<style>',
    '  .real:hover { color: red; }',
    '</style>',
  ].join('\n');
  assert.deepEqual(unguardedHoverRules(stylesOf('src/x.astro', source)), [{ line: 7, selector: '.real:hover' }]);
});
