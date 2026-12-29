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

test('the JSON twin exposes external counts by default alongside selfAudits and includingSelfAudits', async () => {
  const body = await (await jsonTwin(/** @type {any} */ ({}))).json();

  assert.equal(body.selfAudits.excludedByDefault, true);
  assert.equal(body.selfAudits.family, 'steward-audit');
  assert.ok(body.selfAudits.totals.last7Days > 0);
  assert.equal(
    body.totals.last7Days + body.selfAudits.totals.last7Days,
    body.includingSelfAudits.totals.last7Days,
  );
  assert.equal(
    body.totals.last30Days + body.selfAudits.totals.last30Days,
    body.includingSelfAudits.totals.last30Days,
  );
  assert.equal(body.clients.rows.some((row) => row.client === 'steward-audit'), false);
  assert.equal(body.includingSelfAudits.clients.rows.some((row) => row.client === 'steward-audit'), true);

  const extTools = body.mcp.methods.rows.find((row) => row.method === 'tools/call');
  const allTools = body.includingSelfAudits.mcp.methods.rows.find((row) => row.method === 'tools/call');
  assert.ok(allTools.last7Days > extTools.last7Days);

  const extFast = body.a2a.skillsAndTiers.rows.find((row) => row.kind === 'tier' && row.value === 'fast');
  const allFast = body.includingSelfAudits.a2a.skillsAndTiers.rows.find((row) => row.kind === 'tier' && row.value === 'fast');
  assert.ok(allFast.last7Days > extFast.last7Days);
});

test('both twins name the auditor the default counts exclude and the inspector they include', async () => {
  const text = await (await markdownTwin(/** @type {any} */ ({}))).text();
  const body = await (await jsonTwin(/** @type {any} */ ({}))).json();
  const lead = text.split('\n').find((line) => line.startsWith("Fetches of this site's agent surfaces")) ?? '';

  assert.ok(lead.includes("exclude this site's own nightly auditor (`steward-audit`)"));
  assert.ok(lead.includes("include this site's own inspector (`argus`)"));
  assert.ok(body.counts.includes("exclude this site's own nightly auditor (steward-audit)"));
  assert.ok(body.counts.includes("include this site's own inspector (argus)"));
});

test('the markdown twin splits external, self-audit, and combined headline totals', async () => {
  const text = await (await markdownTwin(/** @type {any} */ ({}))).text();

  assert.ok(text.includes('| Window | External | Self-audits | All traffic |'));
  assert.ok(text.includes('## Self-audits'));
  const byClientStart = text.indexOf('## By client');
  const byClientEnd = text.indexOf('## Markdown negotiation');
  assert.ok(byClientStart !== -1 && byClientEnd > byClientStart);
  assert.equal(text.slice(byClientStart, byClientEnd).includes('steward-audit'), false);
});
