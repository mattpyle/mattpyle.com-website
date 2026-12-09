import assert from 'node:assert/strict';
import test from 'node:test';

import { sitePerson } from '../src/data/site-sections.mjs';
import { arrayProperties, frontmatterOf } from './helpers/astro-frontmatter.mjs';

test('the layout lists GitHub and LinkedIn in sameAs and nothing else', () => {
  const lists = arrayProperties(frontmatterOf('src/layouts/Layout.astro'), 'sameAs');

  assert.equal(lists.length, 1);
  assert.deepEqual(lists[0], sitePerson('https://www.mattpyle.com').sameAs);
  assert.deepEqual(lists[0], ['https://github.com/mattpyle', 'https://linkedin.com/in/matt-pyle']);
});
