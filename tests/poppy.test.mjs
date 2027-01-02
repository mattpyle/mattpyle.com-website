import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { MCP_ENDPOINT_URL, PRODUCTION_ORIGIN } from '../src/data/site-origin.mjs';
import { siteResources } from '../src/data/site-resources.mjs';

const poppy = JSON.parse(readFileSync(new URL('../public/.well-known/poppy.json', import.meta.url), 'utf8'));

test('poppy.json speaks for the production host and lists the MCP endpoint', () => {
  assert.equal(poppy.organization.domain, new URL(PRODUCTION_ORIGIN).host);
  const servers = (poppy.apis ?? []).filter((api) => api.type === 'mcp').map((api) => api.url);
  assert.deepEqual(servers, [MCP_ENDPOINT_URL]);
});

test('agents.md names the Poppy version that poppy.json follows', () => {
  const record = siteResources(PRODUCTION_ORIGIN, { skills: [], ardEntryCount: 0 }).find(
    ({ path }) => path === '/.well-known/poppy.json',
  );
  assert.match(record?.summary ?? '', new RegExp(`version ${poppy.protocol_version.replace('.', '\\.')}\\.`));
});
