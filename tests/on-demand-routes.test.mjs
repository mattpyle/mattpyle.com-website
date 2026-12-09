import assert from 'node:assert/strict';
import test from 'node:test';
import { matcherEntries } from './helpers/middleware-matcher.mjs';
import { ON_DEMAND_PATHS, canonicalOnDemandPath } from '../src/lib/on-demand-routes.mjs';
import { trailingSlashRedirectFor } from '../src/lib/trailing-slash.mjs';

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
