import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import postcss from 'postcss';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const MODULE_SELECTOR = /\[\s*data-module\s*=\s*(['"])([^'"]+)\1\s*\]/g;

const filesUnder = (folder, extension) =>
  readdirSync(path.join(ROOT, folder), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(extension))
    .map((entry) => path.join(entry.parentPath, entry.name));

/**
 * @param {string} css
 * @returns {Set<string>}
 */
export function selectedModules(css) {
  const found = new Set();
  postcss.parse(css).walkRules((rule) => {
    for (const match of rule.selector.matchAll(MODULE_SELECTOR)) found.add(match[2]);
  });
  return found;
}

/**
 * @param {unknown} node
 * @param {Set<string>} found
 * @returns {Set<string>}
 */
function collectModules(node, found = new Set()) {
  if (Array.isArray(node)) {
    for (const child of node) collectModules(child, found);
  } else if (node && typeof node === 'object') {
    const attribute = /** @type {Record<string, any>} */ (node);
    if (attribute.type === 'JSXAttribute' && attribute.name?.name === 'data-module' && attribute.value?.type === 'Literal') {
      found.add(String(attribute.value.value));
    }
    for (const child of Object.values(attribute)) collectModules(child, found);
  }
  return found;
}

async function loadParser() {
  try {
    return (await import('@astrojs/compiler-rs')).parse;
  } catch (error) {
    throw new Error(`@astrojs/compiler-rs cannot be imported, so the templates cannot be read: ${error.message}`);
  }
}

test('every data-module value retro.css selects on is set by a template', async () => {
  const parse = await loadParser();
  const templates = new Map();
  for (const file of filesUnder('src', '.astro')) {
    const { ast } = await parse(readFileSync(file, 'utf8'));
    for (const value of collectModules(ast)) templates.set(value, path.relative(ROOT, file));
  }
  assert.ok(templates.size > 20, `expected the templates to set many modules, read ${templates.size}`);

  const orphans = [];
  for (const file of filesUnder('src/styles', '.css')) {
    for (const value of selectedModules(readFileSync(file, 'utf8'))) {
      if (!templates.has(value)) orphans.push(`${path.relative(ROOT, file).split(path.sep).join('/')} selects [data-module='${value}'], which no template sets`);
    }
  }
  assert.deepEqual(orphans, []);
});

test('the reader finds attribute selectors in rules and ignores comments and declarations', () => {
  const css = "/* [data-module='comment'] */ [data-module='a'] .x, [data-module=\"b\"] { content: \"[data-module='c']\"; }";
  assert.deepEqual([...selectedModules(css)].sort(), ['a', 'b']);
});
