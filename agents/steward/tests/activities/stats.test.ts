import { test } from 'node:test';
import assert from 'node:assert/strict';

import { summariseTells } from '../../src/lib/stats.js';
import {
  TELL_CATEGORIES,
  FORMAT_DRIVEN_TELLS,
  VOICE_DRIVEN_TELLS,
  type TellCategory,
} from '../../src/lib/tells.js';

function counts(overrides: Partial<Record<TellCategory, number>> = {}) {
  return Object.fromEntries(
    TELL_CATEGORIES.map((c) => [c, overrides[c] ?? 0]),
  ) as Record<TellCategory, number>;
}

test('densities are per 100 words, not per file', () => {
  const short = summariseTells(counts({ NOT_X_BUT_Y: 5 }), 100);
  const long = summariseTells(counts({ NOT_X_BUT_Y: 5 }), 1000);

  assert.equal(short.tellTotalPer100, 5);
  assert.equal(long.tellTotalPer100, 0.5);
});

test('the voice aggregate excludes format tells and includes em dashes', () => {
  const summary = summariseTells(
    counts({
      NOT_X_BUT_Y: 2,
      STOCK_TRANSITIONS: 1,
      UNIFORM_RHYTHM: 4,
      RULE_OF_THREE: 4,
      EM_DASH_DENSITY: 10,
    }),
    100,
  );

  assert.equal(summary.voiceTellsPer100, 13, 'voice aggregate is wrong');
  assert.equal(summary.formatTellsPer100, 8, 'format aggregate picked up voice tells');
  assert.equal(summary.tellTotalPer100, 21);
  assert.equal(
    (summary.voiceTellsPer100 ?? 0) + (summary.formatTellsPer100 ?? 0),
    summary.tellTotalPer100,
  );
});

test('an unnormalisable review yields nulls, never zeroes', () => {
  for (const words of [0, null]) {
    const summary = summariseTells(counts({ NOT_X_BUT_Y: 3 }), words);
    assert.equal(summary.tellTotalPer100, null);
    assert.equal(summary.voiceTellsPer100, null);
    assert.equal(summary.formatTellsPer100, null);
    assert.equal(summary.tellsPer100, null);
  }
});

test('a review with no ai_tells pass is null, not zero', () => {
  const summary = summariseTells(null, 500);
  assert.equal(summary.tellsPer100, null);
  assert.equal(summary.tellTotalPer100, null);
});

test('every category appears in the per-category densities', () => {
  const summary = summariseTells(counts({ LIST_INFLATION: 1 }), 200);
  assert.equal(Object.keys(summary.tellsPer100 ?? {}).length, TELL_CATEGORIES.length);
  assert.equal(summary.tellsPer100?.LIST_INFLATION, 0.5);
  assert.equal(summary.tellsPer100?.HEDGED_SYMMETRY, 0);
});

test('the format and voice lists do not overlap', () => {
  const overlap = FORMAT_DRIVEN_TELLS.filter((c) => VOICE_DRIVEN_TELLS.includes(c));
  assert.deepEqual(overlap, []);
});
