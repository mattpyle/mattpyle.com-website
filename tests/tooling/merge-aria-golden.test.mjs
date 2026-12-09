import assert from 'node:assert/strict';
import { test } from 'node:test';

import { mergeAriaGolden } from '../../scripts/lib/merge-aria-golden.mjs';

const doc = (...lines) => lines.join('\n');

test('a golden whose page did not change comes back as the same string, CRLF included', () => {
  const golden = [
    '- main:',
    '  - time: /\\d+ [A-Z][a-z]{2} \\d+/',
    '  - code: "/llms.txt"',
    '  - button "Switch to retro mode"',
  ].join('\r\n');
  const tree = doc('- main:', '  - time: 13 Jul 2026', '  - code: /llms.txt', '  - button "Switch to retro mode": Retro mode');

  const result = mergeAriaGolden(golden, tree);

  assert.equal(result.changed, false);
  assert.equal(result.text, golden);
  assert.deepEqual(result.added, []);
  assert.deepEqual(result.removed, []);
});

test('each outcome: kept pattern, kept plain line, changed number, added, removed and re-indented', () => {
  const golden = doc(
    '- main:',
    '  - text: /\\d+ min read updated/',
    '  - heading "Contents" [level=2]',
    '  - definition: "4"',
    '  - paragraph: Gone from the page',
    '  - link "view markdown":',
    '    - /url: /post.md',
  );
  const tree = doc(
    '- main:',
    '  - text: 9 min read updated',
    '  - heading "Contents" [level=2]',
    '  - definition: "2"',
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
      '  - definition: "2"',
      '  - paragraph: New on the page',
      '  - list:',
      '    - listitem:',
      '      - link "view markdown":',
      '        - /url: /post.md',
    ),
  );
  assert.deepEqual(result.removed, ['- definition: "4"', '- paragraph: Gone from the page']);
  assert.deepEqual(result.added, ['- definition: "2"', '- paragraph: New on the page', '- list:', '- listitem:']);
});

test('7 of 15 against 5 of 15: a changed number is rewritten, never kept', () => {
  const result = mergeAriaGolden('- paragraph: 7 of 15 checks passed', '- paragraph: 5 of 15 checks passed');

  assert.equal(result.text, '- paragraph: 5 of 15 checks passed');
  assert.equal(result.changed, true);
});

test('a pattern that no longer matches is rewritten as the page text, not as a new pattern', () => {
  const golden = doc('- paragraph: /\\d+ checks/', "- 'row /Fast Per caller \\d+ One hour/':", '  - cell /\\d+/');
  const tree = doc('- paragraph: no checks', "- 'row \"Fast Per team: 10 One hour\"':", '  - cell "10"');

  const result = mergeAriaGolden(golden, tree);

  assert.equal(result.text, doc('- paragraph: no checks', "- 'row \"Fast Per team: 10 One hour\"':", '  - cell /\\d+/'));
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

  assert.equal(result.text, golden);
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
  const result = mergeAriaGolden('- main', doc('- main', '- code: /v1/', '- /url: /post.md'));

  assert.deepEqual(result.slashed, ['- code: /v1/']);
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
