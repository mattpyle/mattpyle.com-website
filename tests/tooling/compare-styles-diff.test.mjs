import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSummaryLines, diffTrees } from '../../agents/steward/src/lib/style-diff.mjs';

const PROPERTIES = ['color', 'display'];
const RESTING = { color: 'rgb(0, 0, 0)', display: 'block' };

function node(tag, { id = '', classes = [], hint = '', style = {}, before = null, children = [] } = {}) {
  const values = { ...RESTING, ...style };
  return {
    domPath: tag,
    tag,
    id,
    classes,
    hint,
    resting: PROPERTIES.map((p) => values[p]),
    pseudos: { '::before': before, '::after': null },
    selection: ['rgb(0, 0, 255)', 'rgb(255, 255, 255)', 'none'],
    forced: {},
    children,
  };
}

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

const box = (name, color = 'rgb(0, 0, 0)') =>
  node('div', { classes: [name], style: { color }, children: [node('h3', { style: { color } })] });
const wrap = (...children) => node('div', { classes: ['wrap'], children });

const RED = 'rgb(255, 0, 0)';
const BLACK = 'rgb(0, 0, 0)';
const added = (selector) => [selector, '<element>', '<missing>', '<present>'];
const gone = (selector) => [selector, '<element>', '<present>', '<missing>'];
const wrapperAdded = (selector) => [selector, '<element>', '<missing>', '<present> (wrapper)'];
const wrapperGone = (selector) => [selector, '<element>', '<present> (wrapper)', '<missing>'];
const recoloured = (selector) => [selector, 'color', BLACK, RED];

test('a wrapper added around an element with no id is one line, and the element still pairs', () => {
  assert.deepEqual(diff([box('card')], [wrap(box('card', RED))]), [
    wrapperAdded('html > body > div [.wrap]'),
    recoloured('html > body > div > div [.card]'),
    recoloured('html > body > div > div > h3'),
  ]);
});

test('a wrapper removed from around an element with no id is one line, and the element still pairs', () => {
  assert.deepEqual(diff([wrap(box('card'))], [box('card', RED)]), [
    wrapperGone('html > body > div [.wrap]'),
    recoloured('html > body > div [.card]'),
    recoloured('html > body > div > h3'),
  ]);
});

test('a wrapper with a new second child lists that child, added or removed', () => {
  assert.deepEqual(diff([box('card')], [wrap(box('card'), para('note'))]), [
    wrapperAdded('html > body > div [.wrap]'),
    added('html > body > div > p [.note]'),
  ]);
  assert.deepEqual(diff([wrap(box('card'), para('note'))], [box('card')]), [
    wrapperGone('html > body > div [.wrap]'),
    gone('html > body > div > p [.note]'),
  ]);
});

test('one wrapper around two old elements is one line, and both pair', () => {
  const bare = (color) => [box('card', color), node('ul', { style: { color }, children: [node('li')] })];
  assert.deepEqual(diff(bare(BLACK), [wrap(...bare(RED))]), [
    wrapperAdded('html > body > div [.wrap]'),
    recoloured('html > body > div > div [.card]'),
    recoloured('html > body > div > div > h3'),
    recoloured('html > body > div > ul'),
  ]);
  assert.deepEqual(diff([wrap(...bare(BLACK))], bare(RED)), [
    wrapperGone('html > body > div [.wrap]'),
    recoloured('html > body > div [.card]'),
    recoloured('html > body > div > h3'),
    recoloured('html > body > ul'),
  ]);
});

test('a wrapper beside a sibling of the same tag and class takes the right element', () => {
  const list = (color) => node('div', { classes: ['card'], style: { color }, children: [node('ul')] });
  assert.deepEqual(diff([box('card'), list(BLACK)], [wrap(box('card')), list(BLACK)]), [
    wrapperAdded('html > body > div:nth-of-type(1) [.wrap]'),
  ]);
  assert.deepEqual(diff([wrap(box('card')), list(RED)], [box('card'), list(RED)]), [
    wrapperGone('html > body > div:nth-of-type(1) [.wrap]'),
  ]);
});

test('a wrapper that comes with a class rename pairs the element and labels the rename', () => {
  assert.deepEqual(diff([box('card')], [wrap(box('tile', RED))]), [
    wrapperAdded('html > body > div [.wrap]'),
    recoloured('html > body > div > div [.card -> .tile]'),
    recoloured('html > body > div > div > h3'),
  ]);
});

test('a renamed leaf does not pair through a wrapper', () => {
  assert.deepEqual(diff([para('old')], [wrap(para('new'))]), [
    gone('html > body > p [.old]'),
    added('html > body > div [.wrap]'),
  ]);
});

test('an element replaced by a different one reads as removed and inserted', () => {
  const other = node('section', { classes: ['promo'], children: [node('div', { children: [node('ul')] })] });
  assert.deepEqual(diff([box('card')], [other]), [
    gone('html > body > div [.card]'),
    added('html > body > section [.promo]'),
  ]);
  const titled = (hint) => node('div', { classes: ['card'], hint, children: [node('h3')] });
  assert.deepEqual(diff([titled('h:One')], [node('section', { children: [titled('h:Two')] })]), [
    gone('html > body > div [.card]'),
    added('html > body > section'),
  ]);
});

test('two identical elements, one wrapped, pair neither through the wrapper', () => {
  assert.deepEqual(diff([box('card'), box('card')], [wrap(box('card')), box('card')]), [
    gone('html > body > div:nth-of-type(1) > h3'),
    added('html > body > div:nth-of-type(1) > div [.card]'),
  ]);
  assert.deepEqual(diff([box('card')], [box('card'), wrap(box('card'))]), [
    added('html > body > div:nth-of-type(2) [.wrap]'),
  ]);
});

test('a new element inside a card does not turn the card into a wrapper', () => {
  const card = (children) => node('div', { classes: ['card'], children });
  const heading = () => node('h3');
  assert.deepEqual(diff([card([heading()])], [card([node('div', { children: [heading()] })])]), [
    wrapperAdded('html > body > div > div'),
  ]);
});

test('an existing element that gains a card is not a wrapper, and is still compared', () => {
  const panel = (color, ...children) =>
    node('div', { classes: ['panel'], style: { color }, children: [para('lead'), ...children] });
  assert.deepEqual(diff([panel(BLACK), box('card')], [panel(RED, box('card'))]), [
    recoloured('html > body > div [.panel]'),
    added('html > body > div > div [.card]'),
    gone('html > body > div:nth-of-type(2) [.card]'),
  ]);
});

const byId = (id, color = BLACK) => node('div', { id, style: { color } });

test('one wrapper around two elements with ids is one line, and both pair', () => {
  assert.deepEqual(diff([byId('a'), byId('b')], [wrap(byId('a', RED), byId('b', RED))]), [
    wrapperAdded('html > body > div [.wrap]'),
    recoloured('div#a'),
    recoloured('div#b'),
  ]);
  assert.deepEqual(diff([wrap(byId('a'), byId('b'))], [byId('a', RED), byId('b', RED)]), [
    wrapperGone('html > body > div [.wrap]'),
    recoloured('div#a'),
    recoloured('div#b'),
  ]);
});

test('a wrapper removed from around an element with an id lists its other children', () => {
  assert.deepEqual(diff([wrap(byId('a'), para('note'))], [byId('a')]), [
    wrapperGone('html > body > div [.wrap]'),
    gone('html > body > div > p [.note]'),
  ]);
});

test('a wrapper around one element with an id and one without pairs both', () => {
  assert.deepEqual(diff([byId('a'), box('card')], [wrap(byId('a', RED), box('card'))]), [
    wrapperAdded('html > body > div [.wrap]'),
    recoloured('div#a'),
  ]);
  assert.deepEqual(diff([wrap(byId('a'), box('card'))], [byId('a', RED), box('card')]), [
    wrapperGone('html > body > div [.wrap]'),
    recoloured('div#a'),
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

  const other = two('block-size', ['40px', '48px'], ['50px', '54px']);
  assert.deepEqual(buildSummaryLines([...heights, ...other]), [
    `${prefix}block-size: +4px to +8px (x2)`,
    `${prefix}height: +4px to +8px (x2)`,
  ]);
});

test('a box size and a grid track are reported as differences, a resolved position as geometry', () => {
  const names = ['width', 'height', 'grid-template-columns', 'top'];
  const element = (values) => ({
    ...node('p'),
    resting: values,
  });
  const snapshot = (values) => ({
    propNames: names,
    pseudoPropNames: names,
    tree: node('html', { children: [node('body', { children: [element(values)] })] }),
  });
  const found = diffTrees(
    snapshot(['10px', '10px', '1fr', '0px']),
    snapshot(['20px', '20px', '2fr', '5px']),
    { route: '/', appearance: 'modern', width: 390 },
  );

  assert.deepEqual(
    found.map((d) => [d.property, d.isGeometry]),
    [
      ['width', false],
      ['height', false],
      ['grid-template-columns', false],
      ['top', true],
    ],
  );
});

test('a card that gains a card of its own class is not read as a wrapper of the old one', () => {
  const card = (...children) => node('div', { classes: ['card'], children });
  assert.deepEqual(diff([card(node('span'))], [card(card(node('span'))), card(node('em'))]), [
    wrapperAdded('html > body > div:nth-of-type(1) > div [.card]'),
    added('html > body > div:nth-of-type(2) [.card]'),
  ]);
});
