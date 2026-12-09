import assert from 'node:assert/strict';
import test from 'node:test';
import { findPostFailures, main } from '../scripts/validate-route-table.mjs';

const SLASH_REDIRECT = { src: String.raw`^/((?:[^/]+/)*[^/\.]+)$`, headers: { Location: '/$1/' }, status: 308 };

test('a table that serves /a2a and /mcp with or without a slash passes', () => {
  const routes = [
    { src: '^/a2a/?$', dest: '_render' },
    { src: '^/mcp/?$', dest: '_render' },
  ];
  assert.deepEqual(findPostFailures(routes), []);
});

test('the global slash redirect that trailingSlash: always writes fails both endpoints', () => {
  const routes = [SLASH_REDIRECT, { src: '^/a2a/$', dest: '_render' }, { src: '^/mcp/$', dest: '_render' }];
  assert.deepEqual(findPostFailures(routes), [
    `POST /a2a is answered with 308 by the route ${SLASH_REDIRECT.src}`,
    `POST /mcp is answered with 308 by the route ${SLASH_REDIRECT.src}`,
  ]);
});

test('a redirect that applies to GET only does not fail a POST', () => {
  const routes = [
    { ...SLASH_REDIRECT, methods: ['GET', 'HEAD'] },
    { src: '^/a2a/?$', dest: '_render' },
    { src: '^/mcp/?$', dest: '_render' },
  ];
  assert.deepEqual(findPostFailures(routes), []);
});

test('a header route that continues does not hide a later redirect', () => {
  const routes = [
    { src: '^/(.*)$', headers: { 'X-Test': '1' }, continue: true },
    SLASH_REDIRECT,
    { src: '^/a2a/?$', dest: '_render' },
    { src: '^/mcp/?$', dest: '_render' },
  ];
  assert.equal(findPostFailures(routes).length, 2);
});

test('an endpoint that no route matches fails', () => {
  assert.deepEqual(findPostFailures([{ src: '^/a2a/?$', dest: '_render' }]), ['POST /mcp matches no route']);
});

test('main reads a route table from disk and returns the exit code', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'validate-route-table-'));
  const good = join(dir, 'good.json');
  const bad = join(dir, 'bad.json');
  writeFileSync(good, JSON.stringify({ routes: [{ src: '^/a2a/?$', dest: '_render' }, { src: '^/mcp/?$', dest: '_render' }] }));
  writeFileSync(bad, JSON.stringify({ routes: [SLASH_REDIRECT] }));
  const quiet = (run) => {
    const { log, error } = console;
    console.log = console.error = () => {};
    try {
      return run();
    } finally {
      console.log = log;
      console.error = error;
    }
  };
  assert.equal(quiet(() => main(good)), 0);
  assert.equal(quiet(() => main(bad)), 1);
});
