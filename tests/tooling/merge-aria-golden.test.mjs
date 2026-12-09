import assert from 'node:assert/strict';
import { test } from 'node:test';

import { mergeAriaGolden, stripCopy } from '../../scripts/lib/merge-aria-golden.mjs';

const doc = (...lines) => lines.join('\n');

test('a golden whose page did not change comes back as the same string, CRLF included', () => {
  const golden = [
    '- main:',
    '  - time: /\\d+ [A-Z][a-z]{2} \\d+/',
    '  - code',
    '  - button "Switch to retro mode"',
  ].join('\r\n');
  const tree = doc(
    '- main:',
    '  - time: 13 Jul 2026',
    '  - code: /llms.txt',
    '  - button "Switch to retro mode": Retro mode',
  );

  const result = mergeAriaGolden(golden, tree);

  assert.equal(result.changed, false);
  assert.equal(result.text, golden);
  assert.deepEqual(result.added, []);
  assert.deepEqual(result.removed, []);
});

test('each outcome: kept pattern, bare copy, added and removed structure, and re-indented', () => {
  const golden = doc(
    '- main:',
    '  - text: /\\d+ min read updated/',
    '  - heading "Contents" [level=2]',
    '  - paragraph: Gone from the page',
    '  - link "view markdown":',
    '    - /url: /post.md',
  );
  const tree = doc(
    '- main:',
    '  - text: 9 min read updated',
    '  - heading "Contents" [level=2]',
    '  - paragraph: New on the page',
    '  - list:',
    '    - listitem:',
    '      - link "view markdown":',
    '        - /url: /post.md',
  );

  const result = mergeAriaGolden(golden, tree);

  assert.equal(
    result.text,
    doc(
      '- main:',
      '  - text: /\\d+ min read updated/',
      '  - heading "Contents" [level=2]',
      '  - paragraph',
      '  - list:',
      '    - listitem:',
      '      - link "view markdown":',
      '        - /url: /post.md',
    ),
  );
  assert.deepEqual(result.removed, ['- paragraph: Gone from the page']);
  assert.deepEqual(result.added, ['- paragraph', '- list:', '- listitem:']);
});

test('copy on a page is not written: a paragraph, text, a cell name and a row name go bare', () => {
  const tree = doc(
    '- main:',
    '  - paragraph: New sentence.',
    '  - text: loose words',
    '  - table:',
    '    - row "Tier Fast":',
    '      - rowheader "Tier"',
    '      - cell "Fast"',
  );

  const result = mergeAriaGolden('- main', tree);

  assert.equal(
    result.text,
    doc('- main:', '  - paragraph', '  - table:', '    - row:', '      - rowheader "Tier"', '      - cell'),
  );
});

test('a golden that holds copy is rewritten bare, so the next update cannot keep the copy', () => {
  const golden = doc('- main:', '  - paragraph: Old words.', '  - listitem: One');
  const tree = doc('- main:', '  - paragraph: New words.', '  - listitem: Two');

  const first = mergeAriaGolden(golden, tree);

  assert.equal(first.text, doc('- main:', '  - paragraph', '  - listitem'));
  assert.equal(mergeAriaGolden(first.text, tree).changed, false);
});

test('a rewritten sentence in a paragraph leaves the golden as it was', () => {
  const golden = doc('- main:', '  - paragraph', '  - paragraph:', '    - link "A":', '      - /url: /a');
  const tree = doc(
    '- main:',
    '  - paragraph: Reworded.',
    '  - paragraph:',
    '    - text: Before',
    '    - link "A":',
    '      - /url: /a',
    '    - text: after',
  );

  assert.equal(mergeAriaGolden(golden, tree).changed, false);
});

test('names and values that hold structure stay: heading, link, button, region, headers and terms', () => {
  const tree = doc(
    '- region "Tiers":',
    '  - heading "Tiers" [level=2]',
    '  - term: Spec status',
    '  - link "Docs":',
    '    - /url: /docs',
    '  - button "Run"',
    '  - columnheader "Cap"',
    '  - rowheader "Tier"',
  );

  assert.equal(stripCopy(tree, true), tree);
});

test('a pattern on a copy role passes through stripCopy as written', () => {
  const golden = doc(
    '- text: /\\d+ min read/',
    '- time: /\\d+ \\w+ \\d+/',
    '- table:',
    '  - row /Fast Per caller \\d+/:',
    '    - cell /\\d+/',
  );

  assert.equal(stripCopy(golden), golden);
});

test('a parent whose children were all copy loses its colon', () => {
  assert.equal(stripCopy(doc('- listitem:', '  - text: only words')), '- listitem');
  assert.equal(
    stripCopy(doc('- paragraph:', '  - text: before', '  - link "A":', '    - /url: /a')),
    doc('- paragraph:', '  - link "A":', '    - /url: /a'),
  );
});

test('7 of 15 against 5 of 15 in a paragraph is not a change', () => {
  const result = mergeAriaGolden('- paragraph', '- paragraph: 5 of 15 checks passed');

  assert.equal(result.text, '- paragraph');
  assert.equal(result.changed, false);
});

test('a pattern that no longer matches is dropped, and its copy is not written back', () => {
  const golden = doc('- paragraph: /\\d+ checks/', "- 'row /Fast Per caller \\d+ One hour/':", '  - cell /\\d+/');
  const tree = doc('- paragraph: no checks', '- \'row "Fast Per team: 10 One hour"\':', '  - cell "10"');

  const result = mergeAriaGolden(golden, tree);

  assert.equal(result.text, doc('- paragraph', '- row:', '  - cell /\\d+/'));
});

test('a pattern in a name, and one inside a quoted YAML value, are kept', () => {
  const golden = doc(
    '- navigation "Changelog pagination": /showing \\d+ of \\d+/',
    '- listitem: "/first \\\\d+,\\\\d+ characters/"',
  );
  const tree = doc('- navigation "Changelog pagination": showing 15 of 15', '- listitem: "first 8,000 characters"');

  assert.equal(mergeAriaGolden(golden, tree).text, golden);
});

test('lines kept under a looser form are counted and left as they are', () => {
  const golden = doc('- button "Retro"', '- text: ""');
  const tree = doc('- button "Retro": Retro mode', '- text: (opens in a new tab)');

  const result = mergeAriaGolden(golden, tree);

  assert.equal(result.text, '- button "Retro"');
  assert.deepEqual(result.loose, { omittedPart: 0, noValue: 1, emptyText: 1 });
});

test('a line without a name or an attribute the page has is kept, and counted', () => {
  const golden = doc('- region:', '  - heading "Contact"', '  - heading [level=2]', '  - button');
  const tree = doc('- region "Contact":', '  - heading "Contact" [level=2]', '  - heading "More" [level=2]', '  - button "Run": Run');

  const result = mergeAriaGolden(golden, tree);

  assert.equal(result.text, golden);
  assert.deepEqual(result.loose, { omittedPart: 3, noValue: 1, emptyText: 0 });
});

test('a name or an attribute the page lost or changed is a change', () => {
  assert.equal(mergeAriaGolden('- region "Contact"', '- region').text, '- region');
  assert.equal(mergeAriaGolden('- heading "A" [level=2]', '- heading "A"').text, '- heading "A"');
  assert.equal(mergeAriaGolden('- heading "A" [level=2]', '- heading "A" [level=3]').text, '- heading "A" [level=3]');
});

test('a written value that Playwright reads as a pattern is reported', () => {
  const result = mergeAriaGolden('- main', doc('- main', '- term: /v1/', '- /url: /post.md'));

  assert.deepEqual(result.slashed, ['- term: /v1/']);
});

test('a new name that looks like a pattern is written quoted, and the next run keeps it', () => {
  const tree = doc('- link /audit/:', '  - /url: /audit/');

  const first = mergeAriaGolden('- main', doc('- main', tree));
  assert.equal(first.text, doc('- main', '- link "/audit/":', '  - /url: /audit/'));
  assert.equal(mergeAriaGolden(first.text, doc('- main', tree)).changed, false);
});

test('a rewritten golden has LF endings and keeps its final newline or its absence', () => {
  assert.equal(mergeAriaGolden('- main\r\n- status\r\n', '- main\n- paragraph\n- status').text, '- main\n- paragraph\n- status\n');
  assert.equal(mergeAriaGolden('- main\r\n- status', '- main\n- paragraph\n- status').text, '- main\n- paragraph\n- status');
});

test('a line the merge cannot carry over stops it', () => {
  assert.throws(() => mergeAriaGolden('- /children: equal\n- main', '- main'), /cannot read the line/);
  assert.throws(() => mergeAriaGolden('# a note\n- main', '- main'), /cannot read the line/);
});

test('two old lines that both match one page line: the one at the same depth is kept', () => {
  const golden = doc('- main:', '- link /Go .+/', '  - link /Go n.+/');
  const tree = doc('- main:', '  - link "Go now"');

  const result = mergeAriaGolden(golden, tree);

  assert.equal(result.text, doc('- main:', '  - link /Go n.+/'));
  assert.deepEqual(result.removed, ['- link /Go .+/']);
});
