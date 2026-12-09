import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'tsx/esm/api';
import {
  A2A_COUNTS_NOTE,
  A2A_METHODS_LEGEND,
  A2A_SKILLS_LEGEND,
  MCP_CLIENTS_LEGEND,
  MCP_COUNTS_NOTE,
  MCP_METHODS_LEGEND,
} from '../src/lib/activity-summary.mjs';
import { installOfflineEdges } from './helpers/offline-edges.mjs';

installOfflineEdges({ env: { AGENT_TRAFFIC_FIXTURE: '1', VERCEL: undefined } });

register();
const { GET: jsonTwin } = await import('../src/pages/activity.json.ts');
const { GET: markdownTwin } = await import('../src/pages/activity.md.ts');

test('the JSON twin carries the MCP and A2A legends beside their rows, and both counts notes', async () => {
  const body = await (await jsonTwin(/** @type {any} */ ({}))).json();

  assert.equal(body.counted, true);
  assert.equal(body.mcp.clients.proves, MCP_CLIENTS_LEGEND);
  assert.equal(body.mcp.methods.proves, MCP_METHODS_LEGEND);
  assert.equal(body.a2a.methods.proves, A2A_METHODS_LEGEND);
  assert.equal(body.a2a.skillsAndTiers.proves, A2A_SKILLS_LEGEND);
  assert.ok(body.mcp.methods.rows.length > 0 && body.a2a.methods.rows.length > 0);
  assert.ok(body.counts.includes(MCP_COUNTS_NOTE));
  assert.ok(body.counts.includes(A2A_COUNTS_NOTE));
});

test('the markdown twin carries each legend under its heading, and no counts paragraph', async () => {
  const text = await (await markdownTwin(/** @type {any} */ ({}))).text();

  for (const [heading, legend] of [
    ['## MCP clients', MCP_CLIENTS_LEGEND],
    ['## MCP methods', MCP_METHODS_LEGEND],
    ['## A2A methods', A2A_METHODS_LEGEND],
    ['## A2A skills and tiers', A2A_SKILLS_LEGEND],
  ]) {
    assert.ok(text.includes(`${heading}\n\n${legend}`), heading);
  }
  assert.ok(!text.includes(MCP_COUNTS_NOTE));
  assert.ok(!text.includes(A2A_COUNTS_NOTE));
});
