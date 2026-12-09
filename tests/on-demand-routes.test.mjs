import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { ON_DEMAND_PATHS, canonicalOnDemandPath } from '../src/lib/on-demand-routes.mjs';
import { trailingSlashRedirectFor } from '../src/lib/trailing-slash.mjs';

const middlewareSource = readFileSync(fileURLToPath(new URL('../middleware.ts', import.meta.url)), 'utf8');

function matcherEntries() {
  const block = middlewareSource.match(/matcher:\s*\[([\s\S]*?)\]/);
  assert.ok(block, 'middleware.ts must export a config.matcher array');
  return [...block[1].matchAll(/'([^']+)'/g)].map((match) => match[1]);
}

test('a query string on an on-demand path canonicalises to the fully canonical path', () => {
  const expected = {
    '/activity': '/activity/',
    '/activity/': '/activity/',
    '/activity.md': '/activity.md',
    '/activity.json': '/activity.json',
  };
  for (const path of ON_DEMAND_PATHS) {
    assert.equal(canonicalOnDemandPath(path, '?q=abc'), expected[path], path);
  }
});

test('canonicalisation never returns a target that would redirect again', () => {
  for (const path of ON_DEMAND_PATHS) {
    const target = canonicalOnDemandPath(path, '?q=abc');
    assert.equal(trailingSlashRedirectFor(target), null, `${path} -> ${target} redirects again`);
    assert.equal(canonicalOnDemandPath(target, ''), null, `${path} -> ${target} canonicalises again`);
  }
});

test('the same path without a query string is left alone', () => {
  for (const path of ON_DEMAND_PATHS) {
    assert.equal(canonicalOnDemandPath(path, ''), null, path);
  }
});

test('no other path is canonicalised, however it is dressed up', () => {
  const untouched = [
    '/',
    '/about/',
    '/writing/accessibility-and-ai/',
    '/llms.txt',
    '/scorecard/history',
    '/scorecard.txt',
    '/SCORECARD',
  ];
  for (const path of untouched) {
    assert.equal(canonicalOnDemandPath(path, '?utm_source=newsletter'), null, path);
  }
});

test('middleware.ts matches every on-demand path', () => {
  const matcher = matcherEntries();
  for (const path of ON_DEMAND_PATHS) {
    assert.ok(matcher.includes(path), `middleware.ts config.matcher is missing ${path}`);
  }
});

test('the redirect branch runs before anything that counts a hit', () => {
  const handler = middlewareSource.indexOf('export default async function middleware');
  assert.ok(handler > 0, 'the middleware must still export a default handler');

  const redirect = middlewareSource.indexOf('canonicalOnDemandPath(url.pathname', handler);
  const firstCount = middlewareSource.indexOf("countHit('", handler);
  assert.ok(redirect > 0, 'the middleware must call canonicalOnDemandPath');
  assert.ok(firstCount > 0, 'the middleware must still count hits');
  assert.ok(redirect < firstCount, 'canonicalisation must come before the first countHit call');

  for (const call of [...middlewareSource.matchAll(/slashRedirectOrNext\(url,/g)]) {
    assert.ok(call.index > redirect, 'every slash-redirect call must come after canonicalisation');
  }
});
