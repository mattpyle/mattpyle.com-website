import { test } from 'node:test';
import assert from 'node:assert/strict';

import { tempRunName } from '../../src/lib/audit-engine.js';

test('names generated in the same millisecond are still unique', () => {
  const names = Array.from({ length: 5_000 }, () => tempRunName('steward-axe'));
  assert.equal(new Set(names).size, names.length);
});

test('the old pid+timestamp key alone would have collided', () => {
  const old = Array.from({ length: 5_000 }, () => `steward-axe-${process.pid}-${Date.now()}`);
  assert.ok(new Set(old).size < old.length);
});

test('names carry the prefix and the pid, so a stale file is still attributable', () => {
  const name = tempRunName('chrome');
  assert.match(name, new RegExp(`^chrome-${process.pid}-\\d+-\\d+$`));
});
