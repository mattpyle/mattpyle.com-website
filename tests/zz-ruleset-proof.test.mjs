import test from 'node:test';
import assert from 'node:assert/strict';

test('throwaway: a red required check blocks the merge', () => {
  assert.fail('planted failure for the protect-master proof; this pull request is closed unmerged');
});
