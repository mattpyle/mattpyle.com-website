import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const vercel = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
const policies = vercel.headers.flatMap(({ source, headers }) =>
  headers.filter(({ key }) => key.toLowerCase() === 'content-security-policy').map(({ value }) => ({ source, value })),
);

test('vercel.json sends one Content-Security-Policy header, on every path', () => {
  assert.deepEqual(policies.map(({ source }) => source), ['/(.*)']);
});

test("the vercel.json policy holds frame-ancestors 'none', which a prerendered page cannot set in its meta", () => {
  const directives = policies[0].value.split(';').map((directive) => directive.trim());
  assert.ok(directives.includes("frame-ancestors 'none'"), policies[0].value);
});
