import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import postcss from 'postcss';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const FILL = /::-(?:webkit-progress-value|moz-progress-bar)\b/;
const MOTION_ALLOWED = /\(\s*prefers-reduced-motion\s*:\s*no-preference\s*\)/;

function stylesOf(file, source) {
  if (file.endsWith('.css')) return source;
  return [...source.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)].map((match) => match[1]).join('\n');
}

function animatedFillsOutsideMotionQuery(css) {
  const found = [];
  postcss.parse(css).walkDecls(/^animation(?:-name)?$/, (decl) => {
    const rule = decl.parent;
    if (rule?.type !== 'rule' || !FILL.test(rule.selector) || /^none\b/.test(decl.value)) return;
    for (let parent = rule.parent; parent; parent = parent.parent) {
      if (parent.type === 'atrule' && parent.name === 'media' && MOTION_ALLOWED.test(parent.params)) return;
    }
    found.push(rule.selector.replace(/\s+/g, ' '));
  });
  return found;
}

test('the fill check finds an animated fill outside the motion query and passes one inside it', () => {
  assert.deepEqual(animatedFillsOutsideMotionQuery('.bar::-moz-progress-bar { animation: grow 1s both; }'), [
    '.bar::-moz-progress-bar',
  ]);
  assert.deepEqual(
    animatedFillsOutsideMotionQuery(
      '@media (prefers-reduced-motion: no-preference) { .bar::-webkit-progress-value { animation: grow 1s both; } }',
    ),
    [],
  );
  assert.deepEqual(animatedFillsOutsideMotionQuery('.bar::-moz-progress-bar { animation: none; }'), []);
});

test('a progress fill animates only inside @media (prefers-reduced-motion: no-preference)', () => {
  const offenders = readdirSync(`${ROOT}src`, { recursive: true, encoding: 'utf8' })
    .map((path) => `src/${path.replaceAll('\\', '/')}`)
    .filter((path) => path.endsWith('.astro') || path.endsWith('.css'))
    .flatMap((file) =>
      animatedFillsOutsideMotionQuery(stylesOf(file, readFileSync(`${ROOT}${file}`, 'utf8'))).map(
        (selector) => `${file}: ${selector}`,
      ),
    );

  assert.deepEqual(
    offenders,
    [],
    "global.css's reduced-motion block cannot reach a progress bar's fill. Declare the fill's animation inside @media (prefers-reduced-motion: no-preference).",
  );
});
