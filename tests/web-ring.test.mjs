import assert from 'node:assert/strict';
import test from 'node:test';

import { pickOtherIndex } from '../src/lib/web-ring.mjs';

const DRAWS = [0, 0.1, 0.25, 0.5, 0.75, 0.9, 0.9999];

test('a random pick never lands on the member already shown, and stays in the ring', () => {
  for (let length = 2; length <= 6; length += 1) {
    for (let index = 0; index < length; index += 1) {
      for (const draw of DRAWS) {
        const pick = pickOtherIndex(index, length, () => draw);
        assert.notEqual(pick, index, `length ${length}, index ${index}, draw ${draw}`);
        assert.ok(pick >= 0 && pick < length, `length ${length}, index ${index}, draw ${draw} gave ${pick}`);
      }
    }
  }
});

test('a random pick can reach every other member', () => {
  const length = 5;
  const reached = new Set();
  for (let step = 0; step < 100; step += 1) reached.add(pickOtherIndex(2, length, () => step / 100));
  assert.deepEqual([...reached].sort(), [0, 1, 3, 4]);
});

test('a ring of one member returns that member at once', () => {
  assert.equal(pickOtherIndex(0, 1, () => 0.5), 0);
});
