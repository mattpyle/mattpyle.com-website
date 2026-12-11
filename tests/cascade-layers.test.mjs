import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (...parts) => readFileSync(join(root, ...parts), 'utf8');

const CEILINGS = {
  unlayeredAstroFiles: 32,
  retroModulePrefixLines: 348,
};

const RETRO_GUARD = "html:not([data-appearance='retro'])";
const TYPE_AND_COLOUR = /^(color|font|font-[a-z-]+|letter-spacing|text-decoration[a-z-]*|text-shadow|background[a-z-]*|border(-(top|right|bottom|left))?-color)$/;

function withoutComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function blocks(css) {
  const found = [];
  let index = 0;
  while (index < css.length) {
    const open = css.indexOf('{', index);
    if (open < 0) break;
    const prelude = css.slice(index, open);
    const semicolon = prelude.lastIndexOf(';');
    const head = (semicolon < 0 ? prelude : prelude.slice(semicolon + 1)).trim();
    let depth = 1;
    let close = open + 1;
    while (depth > 0 && close < css.length) {
      if (css[close] === '{') depth += 1;
      if (css[close] === '}') depth -= 1;
      close += 1;
    }
    found.push({ head, body: css.slice(open + 1, close - 1) });
    index = close;
  }
  return found;
}

function unlayeredRules(css) {
  const rules = [];
  for (const { head, body } of blocks(css)) {
    if (/^@(layer|font-face|keyframes)\b/.test(head)) continue;
    if (head.startsWith('@')) {
      rules.push(...unlayeredRules(body));
      continue;
    }
    rules.push({ selector: head.replace(/\s+/g, ' '), body });
  }
  return rules;
}

function astroFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return astroFiles(path);
    return entry.name.endsWith('.astro') ? [path] : [];
  });
}

function holdsRuleOutsideComponentsLayer(source) {
  return [...source.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].some(([, style]) =>
    blocks(withoutComments(style)).some(({ head }) => !/^@layer\s+components$/.test(head)),
  );
}

test('the .astro files with a style rule outside @layer components stay at their ceiling', () => {
  const unlayered = astroFiles(join(root, 'src'))
    .filter((file) => holdsRuleOutsideComponentsLayer(readFileSync(file, 'utf8')))
    .map((file) => relative(root, file).replaceAll('\\', '/'))
    .sort();
  const count = unlayered.length;
  assert.ok(
    count <= CEILINGS.unlayeredAstroFiles,
    `${count} .astro files hold a style rule outside @layer components, over the ceiling of ${CEILINGS.unlayeredAstroFiles}. Wrap the new rules in @layer components { … } so Retro rules win by layer order:\n${unlayered.join('\n')}`,
  );
  assert.ok(
    count >= CEILINGS.unlayeredAstroFiles,
    `${count} .astro files hold a style rule outside @layer components. Lower CEILINGS.unlayeredAstroFiles in tests/cascade-layers.test.mjs to ${count}.`,
  );
});

test('the retro.css lines with a [data-module= prefix stay at their ceiling', () => {
  const count = read('src', 'styles', 'retro.css').split('\n').filter((line) => line.includes('[data-module=')).length;
  assert.ok(
    count <= CEILINGS.retroModulePrefixLines,
    `retro.css has ${count} lines with a [data-module= prefix, over the ceiling of ${CEILINGS.retroModulePrefixLines}. Put the new Retro rule in @layer themes and drop a prefix that only adds specificity.`,
  );
  assert.ok(
    count >= CEILINGS.retroModulePrefixLines,
    `retro.css has ${count} lines with a [data-module= prefix. Lower CEILINGS.retroModulePrefixLines in tests/cascade-layers.test.mjs to ${count}.`,
  );
});

test('every unlayered global.css rule that sets type or colour is modern-only or the shared prose base', () => {
  const rules = unlayeredRules(withoutComments(read('src', 'styles', 'global.css')));
  assert.ok(rules.some(({ selector }) => selector.includes(RETRO_GUARD)), 'found no guarded rule; the parser read nothing');
  for (const { selector, body } of rules) {
    const properties = [...body.matchAll(/([a-z-]+)\s*:/g)].map(([, property]) => property).filter((property) => TYPE_AND_COLOUR.test(property));
    if (properties.length === 0) continue;
    for (const part of selector.split(',').map((piece) => piece.trim())) {
      const guarded = part.startsWith(RETRO_GUARD) || part.startsWith(`:where(${RETRO_GUARD})`);
      assert.ok(
        guarded || part.startsWith('.prose'),
        `global.css: "${part}" sets ${properties.join(', ')} outside any layer without ${RETRO_GUARD}. Start the selector with the guard so it never applies in Retro, or move the rule into @layer base so every Retro rule beats it.`,
      );
    }
  }
});
