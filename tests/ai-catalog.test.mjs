import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { AI_CATALOG_SPEC_VERSION } from '../src/lib/ai-catalog.mjs';

const { GET } = await import('../src/pages/.well-known/ai-catalog.json.ts');

const manifest = JSON.parse(readFileSync(new URL('../public/.well-known/ard.json', import.meta.url), 'utf8'));
const catalog = await (await GET()).json();

test('the catalog holds the ARD manifest entries and no others', () => {
  assert.deepEqual(catalog.entries, manifest.entries);
});

test('the catalog declares the AI Catalog release candidate version, and the manifest declares none', () => {
  assert.equal(AI_CATALOG_SPEC_VERSION, '0.9');
  assert.deepEqual(Object.keys(catalog), ['specVersion', 'entries']);
  assert.equal(catalog.specVersion, '0.9');
  assert.equal('specVersion' in manifest, false);
});

test('the catalog names the MCP Server Card', () => {
  const cards = catalog.entries.filter((entry) => entry.type === 'application/mcp-server-card+json');
  assert.deepEqual(cards.map((entry) => entry.url), ['https://www.mattpyle.com/mcp/server-card']);
});
