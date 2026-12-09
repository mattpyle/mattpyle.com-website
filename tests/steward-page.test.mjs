import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { register } from 'tsx/esm/api';
import { PAGE_PATHS } from '../src/data/page-paths.mjs';
import { STEWARD_AGENT_TOKEN, STEWARD_USER_AGENT } from '../src/lib/steward-identity.mjs';
import { stewardLimitRows } from '../src/lib/steward-limits.mjs';

const read = relative =>
  readFileSync(fileURLToPath(new URL(`../${relative}`, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');

register();
const { AUDIT_AGENT_TOKEN, AUDIT_USER_AGENT, AUDIT_VERSION } = await import('@mattpyle/steward/agent-audit/fast');

const userAgent = AUDIT_USER_AGENT;
const token = AUDIT_AGENT_TOKEN;

test('the site quotes the auditor\'s own User-Agent and token, which the /steward page renders', () => {
  assert.equal(STEWARD_USER_AGENT, AUDIT_USER_AGENT);
  assert.equal(STEWARD_AGENT_TOKEN, AUDIT_AGENT_TOKEN);
  assert.ok(userAgent.startsWith(`${token}/${AUDIT_VERSION} `), userAgent);
});

test('agents.md quotes the User-Agent and the refusal token exactly', () => {
  const agents = read('public/agents.md');
  assert.ok(agents.includes(`\`${userAgent}\``), `agents.md does not carry ${userAgent}`);
  assert.ok(
    agents.includes(`User-agent: ${token}\nDisallow: /`),
    `agents.md's refusal snippet does not name ${token}`
  );
});

const DEFAULT_ROWS = [
  { tier: 'Fast', scope: 'Per caller', cap: '10', window: 'One hour' },
  { tier: 'Fast', scope: 'Everyone together', cap: '500', window: 'One UTC day' },
  { tier: 'Deep', scope: 'Per caller', cap: '2', window: 'One UTC day' },
  { tier: 'Deep', scope: 'Everyone together', cap: '10', window: 'One UTC day' },
  { tier: 'Consultant session', scope: 'Per caller', cap: '3', window: 'One UTC day' },
  { tier: 'Consultant session', scope: 'Everyone together', cap: '20', window: 'One UTC day' },
  { tier: 'Read (get_audit)', scope: 'Per caller', cap: '60', window: 'One minute' },
];

test('with no caps in the environment, the limits table shows the defaults, read tier included', () => {
  assert.deepEqual(stewardLimitRows({}), DEFAULT_ROWS);
});

test('the limits table renders the caps this deployment enforces, not the defaults', () => {
  const rows = stewardLimitRows({
    MCP_AUDIT_RATE_PER_CALLER: '25',
    MCP_AUDIT_RATE_WINDOW_SECONDS: '7200',
    MCP_AUDIT_RATE_GLOBAL_PER_DAY: '900',
    MCP_DEEP_RATE_PER_CALLER: '4',
    MCP_DEEP_RATE_GLOBAL_PER_DAY: '40',
    A2A_SESSION_RATE_PER_CALLER: '6',
    A2A_SESSION_RATE_GLOBAL_PER_DAY: '60',
    MCP_READ_RATE_PER_CALLER: '120',
    MCP_READ_RATE_WINDOW_SECONDS: '30',
  });
  assert.deepEqual(
    rows.map(({ cap, window }) => [cap, window]),
    [
      ['25', '2 hours'],
      ['900', 'One UTC day'],
      ['4', 'One UTC day'],
      ['40', 'One UTC day'],
      ['6', 'One UTC day'],
      ['60', 'One UTC day'],
      ['120', '30 seconds'],
    ]
  );
});

test('the User-Agent points at a page this site actually serves', () => {
  const url = userAgent.match(/\(\+(https:\/\/[^)]+)\)/)?.[1];
  assert.equal(url, 'https://www.mattpyle.com/steward');
  assert.ok(PAGE_PATHS.includes('/steward'));
});

test('the discovery document names the endpoint and the server', () => {
  const manifest = JSON.parse(read('public/.well-known/mcp-server'));
  assert.equal(manifest.endpoint, 'https://www.mattpyle.com/mcp');
  assert.equal(manifest.docs, 'https://www.mattpyle.com/steward');
  for (const field of ['mcp_version', 'name', 'endpoint', 'transport']) {
    assert.equal(typeof manifest[field], 'string', `${field} must be a string`);
  }
});

test('the discovery document describes the fast tier and leaves the deep tier to tools/list', () => {
  const { description } = JSON.parse(read('public/.well-known/mcp-server'));
  assert.match(description, /audit_site/);
  assert.doesNotMatch(description, /deep_audit|get_audit/);
});

test('neither discovery document states a rate-limit figure, because the environment sets the caps', () => {
  const figure = /\d+\s+(?:[a-z-]+\s+){0,3}?(?:per|an?|each|every)\s+(?:UTC\s+)?(?:caller|hour|day|minute)\b|limit(?:ed)?\s+(?:to|of|is)\s+\d/i;
  assert.match('Deep audits: 2 per caller per day.', figure);
  for (const file of ['public/.well-known/mcp-server', 'public/mcp/server-card']) {
    assert.doesNotMatch(JSON.parse(read(file)).description, figure, file);
  }
});
