import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { canonicalAuditRedirect } from '../src/lib/audit-canonical.mjs';
import { register } from 'tsx/esm/api';

register();
const { GET } = await import('../src/pages/audit.md.ts');

const ORIGIN = 'https://www.mattpyle.com';
const PATHS = ['/audit/', '/audit.md'];

test('a canonical query is left alone', () => {
  for (const path of PATHS) {
    for (const query of ['', '?url=mattpyle.com', '?url=', '?url=https%3A%2F%2Fa.example%2F%3Fx%3D1%26y%23z']) {
      assert.equal(canonicalAuditRedirect(new URL(`${ORIGIN}${path}${query}`)), null, `${path}${query}`);
    }
  }
});

test('any parameter the page does not read redirects to the canonical URL', () => {
  const cases = [
    ['?url=mattpyle.com&n=1', 'url=mattpyle.com'],
    ['?n=1&url=mattpyle.com', 'url=mattpyle.com'],
    ['?url=a.example&url=b.example', 'url=a.example'],
    ['?url=https%3A%2F%2Fa.example%2F%3Fx%3D1%26y%23z&n=1', 'url=https%3A%2F%2Fa.example%2F%3Fx%3D1%26y%23z'],
  ];
  for (const path of PATHS) {
    for (const [query, canonical] of cases) {
      assert.equal(canonicalAuditRedirect(new URL(`${ORIGIN}${path}${query}`)), `${path}?${canonical}`, query);
    }
    assert.equal(canonicalAuditRedirect(new URL(`${ORIGIN}${path}?n=1`)), path);
  }
});

test('the redirect target never redirects again', () => {
  for (const path of PATHS) {
    for (const value of ['mattpyle.com', 'https://mattpyle.com', 'https://a.example/?x=1&y=2#frag', 'a&b#c']) {
      const first = canonicalAuditRedirect(new URL(`${ORIGIN}${path}?url=${encodeURIComponent(value)}&n=1&utm=2`));
      assert.ok(first, value);
      const target = new URL(first, ORIGIN);
      assert.equal(target.searchParams.get('url'), value);
      assert.equal(canonicalAuditRedirect(target), null, value);
    }
  }
});

test('/audit.md answers 308 to the canonical URL for an unread parameter', async () => {
  const response = await GET({ url: new URL(`${ORIGIN}/audit.md?url=mattpyle.com&n=1`) });
  assert.equal(response.status, 308);
  assert.equal(response.headers.get('Location'), '/audit.md?url=mattpyle.com');
  const bare = await GET({ url: new URL(`${ORIGIN}/audit.md?n=1`) });
  assert.equal(bare.status, 308);
  assert.equal(bare.headers.get('Location'), '/audit.md');
});

test('/audit.md renders a canonical request as before', async () => {
  for (const query of ['', '?url=mattpyle.com']) {
    const response = await GET({ url: new URL(`${ORIGIN}/audit.md${query}`) });
    assert.equal(response.status, 200, query);
    assert.match(response.headers.get('Content-Type'), /text\/markdown/);
  }
});

test('the page redirects through the same helper before it reads the store', () => {
  const source = readFileSync(new URL('../src/pages/audit.astro', import.meta.url), 'utf8');
  const redirect = source.indexOf('Astro.redirect(canonical, 308)');
  assert.ok(redirect > 0);
  assert.ok(source.indexOf('canonicalAuditRedirect(Astro.url)') > 0);
  assert.ok(redirect < source.indexOf("Astro.url.searchParams.get('url')"));
});
