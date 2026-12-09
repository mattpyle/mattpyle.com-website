import assert from 'node:assert/strict';
import test from 'node:test';
import { scanTree } from '../scripts/check-inline-tag-wrapping.mjs';

test('no line break in an .astro template joins a word to an inline tag', () => {
  const found = scanTree();
  const report = found.map(({ file, line, previous, current }) => `${file}:${line}\n    ${previous}\n    ${current}`);
  assert.deepEqual(report, [], `line breaks that lose their space in the built HTML:\n${report.join('\n')}`);
});
