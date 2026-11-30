/**
 * The pairing, diff and summary code behind `npm run compare:styles`
 * (scripts/lib/style-diff.mjs), on small hand-built element trees.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSummaryLines, diffTrees } from '../scripts/lib/style-diff.mjs';

const PROPERTIES = ['color', 'display'];
const RESTING = { color: 'rgb(0, 0, 0)', display: 'block' };

/** An element as the browser pass captures it. */
function node(tag, { id = '', classes = [], style = {}, before = null, children = [] } = {}) {
  const values = { ...RESTING, ...style };
  return {
    domPath: tag,
    tag,
    id,
    classes,
    hint: '',
    resting: PROPERTIES.map((p) => values[p]),
    pseudos: { '::before': before, '::after': null },
    selection: ['rgb(0, 0, 255)', 'rgb(255, 255, 255)', 'none'],
    forced: {},
    children,
  };
}

/** Diff two `<body>` child lists, as [selector, property, before, after] rows. */
function diff(beforeChildren, afterChildren) {
  const snapshot = (children) => ({
    propNames: PROPERTIES,
    pseudoPropNames: PROPERTIES,
    tree: node('html', { children: [node('body', { children })] }),
  });
  return diffTrees(snapshot(beforeChildren), snapshot(afterChildren), {
    route: '/',
    appearance: 'modern',
    width: 390,
  }).map((d) => [d.selector, d.property, d.before, d.after]);
}

const para = (name) => node('p', { classes: [name] });
const extra = () => node('p', { classes: ['note'], children: [node('span')] });

test('an inserted element is one line, and its siblings still pair', () => {
  const rows = diff([para('first'), para('last')], [para('first'), extra(), para('last')]);
  assert.deepEqual(rows, [
    ['html > body > p:nth-of-type(2) [.note]', '<element>', '<missing>', '<present>'],
  ]);
});

test('a removed element is one line, and its siblings still pair', () => {
  const rows = diff([para('first'), extra(), para('last')], [para('first'), para('last')]);
  assert.deepEqual(rows, [
    ['html > body > p:nth-of-type(2) [.note]', '<element>', '<present>', '<missing>'],
  ]);
});

test('a wrapper around an element with an id is one line, and the element still pairs', () => {
  const target = (color) => node('div', { id: 'target', style: { color } });
  const rows = diff(
    [node('section', { children: [target('rgb(0, 0, 0)')] })],
    [
      node('section', {
        children: [node('div', { classes: ['wrap'], children: [target('rgb(255, 0, 0)')] })],
      }),
    ],
  );
  assert.deepEqual(rows, [
    ['html > body > section > div [.wrap]', '<element>', '<missing>', '<present> (wrapper)'],
    ['div#target', 'color', 'rgb(0, 0, 0)', 'rgb(255, 0, 0)'],
  ]);
});

// A known limit, pinned so a change to it is deliberate: wrapper detection needs an id. Without one
// the wrapper pairs with the old element by tag, and the element itself reads as inserted.
test('a wrapper around an element with no id pairs the wrapper with the old element', () => {
  const card = (children) => node('div', { classes: ['card'], children });
  const rows = diff(
    [card([node('h3')])],
    [node('div', { classes: ['wrap'], children: [card([node('h3')])] })],
  );
  assert.deepEqual(rows, [
    ['html > body > div > h3', '<element>', '<present>', '<missing>'],
    ['html > body > div > div [.card]', '<element>', '<missing>', '<present>'],
  ]);
});

test('a renamed class is no difference, and labels one that is', () => {
  assert.deepEqual(
    diff([node('div', { classes: ['wm-sr-only'] })], [node('div', { classes: ['sr-only'] })]),
    [],
  );
  assert.deepEqual(
    diff(
      [node('div', { classes: ['wm-sr-only'] })],
      [node('div', { classes: ['sr-only'], style: { display: 'none' } })],
    ),
    [['html > body > div [.wm-sr-only -> .sr-only]', 'display', 'block', 'none']],
  );
});

test('a pseudo-element that appeared is one line', () => {
  const painted = { content: '"*"', values: ['rgb(255, 0, 0)', 'inline'] };
  assert.deepEqual(diff([node('h2')], [node('h2', { before: painted })]), [
    ['html > body > h2', '::before', '<absent>', '<present> (content: "*")'],
  ]);
});

/** One difference as diffTrees records it, for the summary. */
function record(property, before, after, { selector = 'main > div', width = 390 } = {}) {
  return {
    route: '/',
    appearance: 'modern',
    width,
    selector,
    elementKind: 'div [.row]',
    property,
    before,
    after,
  };
}

const two = (property, first, second) => [
  record(property, ...first, { selector: 'a' }),
  record(property, ...second, { selector: 'b', width: 1280 }),
];
const prefix = '  [modern 390px,1280px] / | div [.row] | ';

test('a size property gets one line with the count and the range', () => {
  assert.deepEqual(buildSummaryLines(two('height', ['40px', '14px'], ['100px', '92px'])), [
    `${prefix}height: -26px to -8px (x2)`,
  ]);
});

test('a range says when the changes grow and shrink', () => {
  assert.deepEqual(buildSummaryLines(two('height', ['40px', '32px'], ['100px', '132px'])), [
    `${prefix}height: -8px to +32px, grows and shrinks (x2)`,
  ]);
});

test('grid tracks give the range of the tracks that moved', () => {
  const rows = two('grid-template-rows', ['20px 40px', '20px 42px'], ['10px 10px', '13px 10px']);
  assert.deepEqual(buildSummaryLines(rows), [`${prefix}grid-template-rows: +2px to +3px (x2)`]);
});

test('a single pair of values keeps them, with the change', () => {
  assert.deepEqual(buildSummaryLines([record('width', '225.656px', '244.469px')]), [
    '  [modern 390px] / | main > div | width: 225.656px -> 244.469px (+18.813px) (x1)',
  ]);
});

test('a size value that cannot be subtracted keeps its exact line', () => {
  const rows = [
    ...two('height', ['40px', '44px'], ['50px', '58px']),
    record('height', 'auto', '20px', { selector: 'c' }),
    record('grid-template-columns', '10px', '10px 10px', { selector: 'd' }),
  ];
  assert.deepEqual(buildSummaryLines(rows), [
    '  [modern 390px] / | d | grid-template-columns: 10px -> 10px 10px (x1)',
    `${prefix}height: +4px to +8px (x2)`,
    '  [modern 390px] / | c | height: auto -> 20px (x1)',
  ]);
});

test('other properties keep one line per pair of exact values', () => {
  const rows = two(
    'color',
    ['rgb(0, 0, 0)', 'rgb(255, 0, 0)'],
    ['rgb(9, 9, 9)', 'rgb(255, 0, 0)'],
  );
  assert.deepEqual(buildSummaryLines(rows), [
    '  [modern 390px] / | a | color: rgb(0, 0, 0) -> rgb(255, 0, 0) (x1)',
    '  [modern 1280px] / | b | color: rgb(9, 9, 9) -> rgb(255, 0, 0) (x1)',
  ]);
  // Padding is a length too, and is not one of the six size properties.
  assert.equal(buildSummaryLines(two('padding-top', ['1px', '2px'], ['3px', '4px'])).length, 2);
});

test('height and block-size share a line only when their differences are identical', () => {
  const heights = two('height', ['40px', '44px'], ['50px', '58px']);
  const as = (property) => heights.map((d) => ({ ...d, property }));
  assert.deepEqual(buildSummaryLines([...heights, ...as('block-size')]), [
    `${prefix}height, block-size: +4px to +8px (x2)`,
  ]);
  assert.deepEqual(
    buildSummaryLines([
      ...as(':hover width'),
      ...as(':hover inline-size'),
    ]),
    [`${prefix}:hover width, inline-size: +4px to +8px (x2)`],
  );

  // Same range and count, different values underneath: two lines.
  const other = two('block-size', ['40px', '48px'], ['50px', '54px']);
  assert.deepEqual(buildSummaryLines([...heights, ...other]), [
    `${prefix}block-size: +4px to +8px (x2)`,
    `${prefix}height: +4px to +8px (x2)`,
  ]);
});
