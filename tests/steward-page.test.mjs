import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const read = relative =>
  readFileSync(fileURLToPath(new URL(`../${relative}`, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');

const safeFetch = read('agents/steward/src/lib/agent-audit/safe-fetch.ts');
const checks = read('agents/steward/src/lib/agent-audit/checks.ts');

const version = safeFetch.match(/export const AUDIT_VERSION = '([^']+)'/)?.[1];
const userAgentTemplate = safeFetch.match(/export const AUDIT_USER_AGENT = `([^`]+)`/)?.[1];
const userAgent = userAgentTemplate?.replace('${AUDIT_VERSION}', version ?? '');
const token = checks.match(/export const AUDIT_AGENT_TOKEN = '([^']+)'/)?.[1];

test('the constants this test pins are still where it looks for them', () => {
  assert.ok(version, 'AUDIT_VERSION not found in agents/steward/src/lib/agent-audit/safe-fetch.ts');
  assert.ok(
    userAgentTemplate,
    'AUDIT_USER_AGENT is not a template literal in agents/steward/src/lib/agent-audit/safe-fetch.ts'
  );
  assert.ok(token, 'AUDIT_AGENT_TOKEN not found in agents/steward/src/lib/agent-audit/checks.ts');
  assert.equal(userAgent.split('/')[0], token);
  assert.equal(userAgent.split('/')[1].split(' ')[0], version);
});

test('the /steward page quotes the User-Agent and the token exactly', () => {
  const page = read('src/pages/steward.astro');
  assert.equal(page.match(/const USER_AGENT = '([^']+)'/)?.[1], userAgent);
  assert.equal(page.match(/const AGENT_TOKEN = '([^']+)'/)?.[1], token);
});

test('agents.md quotes the User-Agent and the refusal token exactly', () => {
  const agents = read('public/agents.md');
  assert.ok(agents.includes(`\`${userAgent}\``), `agents.md does not carry ${userAgent}`);
  assert.ok(
    agents.includes(`User-agent: ${token}\nDisallow: /`),
    `agents.md's refusal snippet does not name ${token}`
  );
});

test('the limits table renders the caps this deployment enforces, not the defaults', () => {
  const page = read('src/pages/steward.astro');

  assert.match(page, /readLimits\(process\.env\)/, 'the fast caps must resolve through readLimits');
  assert.match(
    page,
    /readDeepLimits\(process\.env\)/,
    'the deep caps must resolve through readDeepLimits'
  );
  assert.match(
    page,
    /readSessionLimits\(process\.env\)/,
    'the consultant session caps must resolve through readSessionLimits'
  );
  assert.doesNotMatch(
    page,
    /\{DEFAULT_[A-Z_]+\}/,
    'a DEFAULT_ constant rendered into the page is a cap that ignores the environment'
  );
});

test('the User-Agent points at a page this site actually serves', () => {
  const url = userAgent.match(/\(\+(https:\/\/[^)]+)\)/)?.[1];
  assert.equal(url, 'https://www.mattpyle.com/steward');
  assert.ok(
    readFileSync(fileURLToPath(new URL('../src/pages/steward.astro', import.meta.url))).length > 0
  );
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
