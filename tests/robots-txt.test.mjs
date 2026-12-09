import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'tsx/esm/api';
import RobotsTxtAudit from 'lighthouse/core/audits/seo/robots-txt.js';

register();
const { GET } = await import('../src/pages/robots.txt.ts');

/** @param {string} content */
function lighthouseErrors(content) {
  const result = RobotsTxtAudit.audit({ RobotsTxt: { status: 200, content } });
  return result.details.items.map(({ index, line, message }) => `${index}: ${line}: ${message}`);
}

async function robotsBody() {
  const response = await GET(/** @type {any} */ ({ site: new URL('https://site.test/') }));
  assert.equal(response.status, 200);
  return response.text();
}

test('Lighthouse finds no error in the robots.txt body', async () => {
  assert.deepEqual(lighthouseErrors(await robotsBody()), []);
});

test('the audit run here rejects a directive it does not know and accepts one it does', () => {
  assert.deepEqual(lighthouseErrors('User-agent: *\nFoo: bar\n'), ['2: Foo: bar: Unknown directive']);
  assert.deepEqual(lighthouseErrors('User-agent: *\nContent-Signal: search=yes\nAllow: /\n'), []);
});
