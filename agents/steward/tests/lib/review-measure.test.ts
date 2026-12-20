import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  HIT_MIN,
  REPORT_LINES_MAX,
  STYLE_PROPS,
  CROPS_MAX,
  capLines,
  cropsFor,
  diffTrees,
  formatPixels,
  formatRecords,
  stableLineDiff,
  stableRecords,
  withoutOrigin,
  type MeasuredNode,
} from '../../scripts/review-look.mjs';

const SITE_COPY = fileURLToPath(new URL('../../../../scripts/lib/style-diff.mjs', import.meta.url));
const STEWARD_COPY = fileURLToPath(new URL('../../scripts/lib/style-diff.mjs', import.meta.url));

const style = (over: Record<string, string> = {}) => STYLE_PROPS.map((prop) => over[prop] ?? (prop === 'display' ? 'block' : '0px'));

function node(tag: string, over: Partial<MeasuredNode> = {}): MeasuredNode {
  return { tag, id: '', classes: [], hint: '', href: '', text: '', box: [0, 0, 100, 20], style: style(), lines: null, target: tag === 'a', children: [], ...over };
}

const link = (n: number, over: Partial<MeasuredNode> = {}) =>
  node('a', { href: `#h${n}`, text: `Heading ${n}`, lines: [`Heading ${n}`], box: [0, n * 24, 210, 24], ...over });

test('the reviewer\'s copy of style-diff.mjs is the site\'s file, byte for byte', async () => {
  assert.equal(await fs.readFile(STEWARD_COPY, 'utf8'), await fs.readFile(SITE_COPY, 'utf8'), 'copy scripts/lib/style-diff.mjs to agents/steward/scripts/lib/');
});

test('links moved two levels down into a list are paired and compared: display, width and the words on each line', () => {
  const before = node('body', { children: [node('nav', { classes: ['rail-contents'], children: [1, 2].map((n) => link(n)) })] });
  const after = node('body', {
    children: [
      node('nav', {
        classes: ['rail-contents'],
        children: [
          node('ol', {
            children: [1, 2].map((n) =>
              node('li', {
                children: [link(n, n === 2 ? { box: [0, 48, 168, 46], style: style({ display: 'inline' }), lines: ['Heading', '2'] } : { box: [0, 24, 154, 22], style: style({ display: 'inline' }) })],
              }),
            ),
          }),
        ],
      }),
    ],
  });
  const records = diffTrees(before, after);
  const has = (want: Record<string, unknown>) => records.some((record) => Object.entries(want).every(([key, value]) => JSON.stringify(record[key as keyof typeof record]) === JSON.stringify(value)));
  const first = 'body > nav > ol > li:nth-of-type(1) > a';
  assert.ok(has({ kind: 'moved', path: 'body > nav > a:nth-of-type(1)', to: first }), JSON.stringify(records));
  assert.ok(has({ kind: 'style', path: first, prop: 'display', before: 'block', after: 'inline' }));
  assert.ok(has({ kind: 'size', path: first, before: '210x24', after: '154x22' }));
  assert.ok(has({ kind: 'lines', path: 'body > nav > ol > li:nth-of-type(2) > a', before: ['Heading 2'], after: ['Heading', '2'] }));
  assert.ok(has({ kind: 'target', path: first, before: '210x24', after: '154x22', small: true }));
  assert.ok(has({ kind: 'added', path: 'body > nav > ol', note: 'holds moved elements' }));
  assert.ok(!records.some((record) => record.kind === 'removed'), 'nothing reads as removed');
});

test('a moved line break with the same count of lines is still a difference', () => {
  const before = node('body', { children: [link(5, { lines: ['But how does this', 'site score?'] })] });
  const after = node('body', { children: [link(5, { lines: ['But how does this site', 'score?'] })] });
  assert.deepEqual(diffTrees(before, after), [{ kind: 'lines', path: 'body > a', before: ['But how does this', 'site score?'], after: ['But how does this site', 'score?'] }]);
});

test('style is compared only where a box, the lines or the place changed', () => {
  const before = node('body', { children: [node('p', { style: style({ 'font-weight': '400' }) })] });
  const after = node('body', { children: [node('p', { style: style({ 'font-weight': '700' }) })] });
  assert.deepEqual(diffTrees(before, after), []);
});

test('everything below a point that moved by the same amount is one line', () => {
  const below = (y: number) => [1, 2, 3].map((n) => node('p', { box: [0, y + n * 30, 100, 20] }));
  const lines = formatRecords(diffTrees(node('body', { children: below(0) }), node('body', { children: below(24) })));
  assert.equal(lines.length, 1, 'one line for the three');
  assert.ok(lines[0]!.includes('24') && lines[0]!.includes('body > p:nth-of-type(1)'), lines[0]);
});

test('a difference that shows between two loads of one side is left out', () => {
  const settled = node('body', { children: [node('p', { box: [0, 0, 100, 20] })] });
  const flaky = node('body', { children: [node('p', { box: [0, 0, 100, 40] })] });
  const real = diffTrees(settled, flaky);
  assert.equal(stableRecords(real, [diffTrees(settled, settled), diffTrees(flaky, flaky)]).kept.length, 1, 'stable on both sides: kept');
  const { kept, dropped } = stableRecords(real, [diffTrees(settled, flaky), []]);
  assert.deepEqual(kept, []);
  assert.equal(dropped, 1);
  assert.deepEqual(stableLineDiff('a\nb\nclock 10:01', 'a\nc\nclock 10:02', [['clock 10:01', 'clock 10:03'], ['', '']]), ['- b', '+ c'], 'a line whose numbers change between loads of one side is left out');
});

test('each side\'s own origin is read as one origin before the text is compared', () => {
  const base = 'https://mattpyle-com-website-aaa-mattpyles-projects.vercel.app';
  const preview = 'https://mattpyle-com-website-bbb-mattpyles-projects.vercel.app';
  const share = (origin: string) => `canonical: ${origin}/a/\nhttps://claude.ai/new?q=Read+from+${encodeURIComponent(origin)}%2Fa%2F`;
  assert.deepEqual(stableLineDiff(withoutOrigin(share(base), base), withoutOrigin(share(preview), preview), []), []);
});

test(`a page's report is capped at ${REPORT_LINES_MAX} lines, and says how many it left out`, () => {
  assert.equal(REPORT_LINES_MAX, 400);
  const lines = Array.from({ length: 1000 }, (_, i) => `line ${i}`);
  const capped = capLines(lines);
  assert.equal(capped.length, REPORT_LINES_MAX);
  assert.ok(capped.at(-1)?.includes(String(1000 - (REPORT_LINES_MAX - 1))), 'the last line holds the count left out');
  assert.deepEqual(capLines(['a', 'b']), ['a', 'b']);
});

test('pixels that changed with nothing measured to explain them are named as an unexplained visual change', () => {
  const changed = { changedShare: 0.02, bands: [[100, 140]] as Array<[number, number]>, heights: [900, 900] as [number, number] };
  const unexplained = formatPixels(changed, 0, false);
  const explained = formatPixels(changed, 0, true);
  const flagged = unexplained.filter((line) => !explained.includes(line));
  assert.equal(flagged.length, 1, 'one extra line flags the change');
  assert.ok(!formatPixels(changed, 0.05, false).includes(flagged[0]!), 'within the noise of one side');
  assert.ok(explained[0]!.includes('2.00') && explained[0]!.includes('100-140'), explained[0]);
});

test(`the session gets pictures only as crops of flagged elements, at most ${CROPS_MAX} for a width`, () => {
  const before = node('body', { children: Array.from({ length: 9 }, (_, n) => node('p', { box: [10, n * 40, 100, 20], lines: [`line ${n}`] })) });
  const after = node('body', { children: Array.from({ length: 9 }, (_, n) => node('p', { box: [10, n * 40, n === 0 ? 100 : 120, 20], lines: [`line ${n}`] })) });
  const records = diffTrees(before, after);
  const crops = cropsFor(records, before, after, 390);
  assert.equal(crops.length, CROPS_MAX);
  assert.deepEqual(crops[0], { path: 'body > p:nth-of-type(2)', before: [0, 24, 132, 52], after: [0, 24, 152, 52] });
  const shifted = node('body', { children: [node('p', { box: [10, 400, 100, 20] })] });
  assert.deepEqual(cropsFor(diffTrees(node('body', { children: [node('p')] }), shifted), node('body', { children: [node('p')] }), shifted, 390), [], 'a moved element with nothing else changed is no crop');
});
