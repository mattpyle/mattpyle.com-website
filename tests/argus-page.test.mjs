import assert from 'node:assert/strict';
import test from 'node:test';
import { PAGE_PATHS } from '../src/data/page-paths.mjs';
import { ARGUS_USER_AGENT } from '../src/lib/argus-identity.mjs';

test('the Argus User-Agent points at a page this site actually serves', () => {
  const url = ARGUS_USER_AGENT.match(/\+(https:\/\/[^)]+)\)/)?.[1];
  assert.equal(url, 'https://www.mattpyle.com/argus');
  assert.ok(PAGE_PATHS.includes('/argus'));
});
