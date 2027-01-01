import assert from 'node:assert/strict';
import test from 'node:test';

import { sitePerson } from '../src/data/site-sections.mjs';
import { constString, frontmatterOf } from './helpers/astro-frontmatter.mjs';

test('the site names GitHub and LinkedIn in sameAs and nothing else', () => {
  assert.deepEqual(sitePerson('https://www.mattpyle.com').sameAs, ['https://github.com/mattpyle', 'https://linkedin.com/in/matt-pyle']);
});

test('the WebMCP page description is 120 to 155 characters', () => {
  const { length } = constString(frontmatterOf('src/pages/webmcp/index.astro'), 'description');

  assert.ok(length >= 120 && length <= 155, `description is ${length} characters`);
});
