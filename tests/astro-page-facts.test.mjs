import assert from 'node:assert/strict';
import test from 'node:test';

import { sitePerson } from '../src/data/site-sections.mjs';
import { arrayProperties, constString, frontmatterOf } from './helpers/astro-frontmatter.mjs';

test('the layout lists GitHub and LinkedIn in sameAs and nothing else', () => {
  const lists = arrayProperties(frontmatterOf('src/layouts/Layout.astro'), 'sameAs');

  assert.equal(lists.length, 1);
  assert.deepEqual(lists[0], sitePerson('https://www.mattpyle.com').sameAs);
  assert.deepEqual(lists[0], ['https://github.com/mattpyle', 'https://linkedin.com/in/matt-pyle']);
});

test('the WebMCP page description is 120 to 155 characters', () => {
  const { length } = constString(frontmatterOf('src/pages/webmcp/index.astro'), 'description');

  assert.ok(length >= 120 && length <= 155, `description is ${length} characters`);
});
