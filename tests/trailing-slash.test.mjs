import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { trailingSlashRedirectFor } from '../src/lib/trailing-slash.mjs';
import { AGENT_SURFACE_PATHS, WELL_KNOWN_SURFACE_PATHS } from '../src/lib/agent-surfaces.mjs';
import { ON_DEMAND_PATHS } from '../src/lib/on-demand-routes.mjs';

const middlewareSource = readFileSync(fileURLToPath(new URL('../middleware.ts', import.meta.url)), 'utf8');

test('a slash-less page path redirects to the slash form', () => {
  const cases = [
    ['/about', '/about/'],
    ['/writing', '/writing/'],
    ['/changelog', '/changelog/'],
    ['/scorecard', '/scorecard/'],
    ['/webmcp', '/webmcp/'],
    ['/steward', '/steward/'],
    ['/projects', '/projects/'],
    ['/writing/accessibility-and-ai', '/writing/accessibility-and-ai/'],
    ['/changelog/astro-rebuild', '/changelog/astro-rebuild/'],
    ['/changelog/2', '/changelog/2/'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(trailingSlashRedirectFor(input), expected, input);
  }
});

test('a path already in the slash form is left alone', () => {
  const canonical = [
    '/',
    '/about/',
    '/writing/',
    '/scorecard/',
    '/writing/accessibility-and-ai/',
    '/changelog/astro-rebuild/',
  ];
  for (const path of canonical) {
    assert.equal(trailingSlashRedirectFor(path), null, path);
  }
});

test('an extension path is never given a slash form', () => {
  const files = [
    '/writing/accessibility-and-ai.md',
    '/changelog/astro-rebuild.md',
    '/about.md',
    '/scorecard.md',
    '/rss.xml',
    '/og-fallback.png',
    '/fonts/jetbrains-mono-latin.woff2',
  ];
  for (const path of files) {
    assert.equal(trailingSlashRedirectFor(path), null, path);
  }
});

test('every advertised agent surface is left alone', () => {
  for (const path of [...AGENT_SURFACE_PATHS, ...WELL_KNOWN_SURFACE_PATHS]) {
    assert.equal(trailingSlashRedirectFor(path), null, path);
  }
});

test('only the final segment is inspected for an extension', () => {
  assert.equal(trailingSlashRedirectFor('/.well-known/agent-skills'), '/.well-known/agent-skills/');
});

test('the redirect runs after the markdown negotiation branch', () => {
  const negotiation = middlewareSource.indexOf('prefersMarkdown(accept)');
  const redirect = middlewareSource.indexOf('function slashRedirectOrNext');
  const firstCall = middlewareSource.indexOf('slashRedirectOrNext(url,');
  assert.ok(negotiation > 0, 'the middleware must still consult prefersMarkdown');
  assert.ok(redirect > 0, 'the middleware must define slashRedirectOrNext');
  assert.ok(
    firstCall > negotiation,
    'no slash redirect may be issued before the markdown negotiation decision'
  );
});

test('the JSON-RPC POST endpoints are absent from the matcher, so the redirect can never reach them', () => {
  const block = middlewareSource.match(/matcher:\s*\[([\s\S]*?)\]/);
  assert.ok(block, 'middleware.ts must export a config.matcher array');
  const matcher = [...block[1].matchAll(/'([^']+)'/g)].map((match) => match[1]);
  for (const path of ['/a2a', '/mcp']) {
    assert.ok(!matcher.includes(path), `config.matcher must not include ${path}`);
    assert.ok(!matcher.includes(`${path}/`), `config.matcher must not include ${path}/`);
    assert.equal(trailingSlashRedirectFor(path), `${path}/`);
  }
});

test('neither POST endpoint is in a list that the matcher mirrors', () => {
  for (const path of ['/a2a', '/mcp']) {
    assert.ok(!ON_DEMAND_PATHS.includes(path), `${path} must not be an on-demand path`);
    assert.ok(!AGENT_SURFACE_PATHS.includes(path), `${path} must not be an agent surface`);
  }
});
