import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const repo = fileURLToPath(new URL('../..', import.meta.url));

const STUBS = {
  'src/lib/agent-skills.mjs': 'export const readSkills = () => []; export const skillUrlFor = (name) => `/skills/${name}`;',
  'src/lib/mcp-audit-server.mjs':
    "export const SERVED_PROTOCOL_VERSIONS = ['1']; export const SERVER_NAME = 'server'; export const TOOL_NAME = 'tool'; export const DEEP_TOOL_NAME = 'deep'; export const GET_AUDIT_TOOL_NAME = 'get';",
  'scripts/lib/json-schema.mjs': 'export const validate = () => [];',
  'src/data/site-origin.mjs': "export const PRODUCTION_ORIGIN = 'https://www.mattpyle.com'; export const MCP_ENDPOINT_URL = 'https://www.mattpyle.com/mcp';",
};

/**
 * @param {string} script
 * @param {Record<string, string>} documents
 */
function run(script, documents) {
  const dir = mkdtempSync(join(tmpdir(), 'validate-discovery-'));
  try {
    for (const [path, text] of Object.entries({ ...STUBS, ...documents })) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    copyFileSync(join(repo, 'scripts', script), join(dir, 'scripts', script));
    return spawnSync(process.execPath, [join(dir, 'scripts', script)], { encoding: 'utf8' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('an ARD manifest with no entry fails and names the missing list', () => {
  for (const manifest of ['{}', '{"entries":[]}']) {
    const result = run('validate-ard-manifest.mjs', {
      'public/.well-known/ard.json': manifest,
      'public/.well-known/agent-card.json': '{"skills":[]}',
    });
    assert.equal(result.status, 1, manifest);
    assert.match(result.stderr, /entries must be a non-empty array/);
  }
});

test('an ARD manifest that carries specVersion fails and names the member', () => {
  const result = run('validate-ard-manifest.mjs', {
    'public/.well-known/ard.json': '{"specVersion":"1.0","entries":[]}',
    'public/.well-known/agent-card.json': '{"skills":[]}',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /specVersion belongs to the AI Catalog document/);
});

test('an empty ARD manifest file fails as unreadable JSON', () => {
  const result = run('validate-ard-manifest.mjs', {
    'public/.well-known/ard.json': '',
    'public/.well-known/agent-card.json': '{"skills":[]}',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /is not valid JSON/);
});

test('an empty MCP discovery document fails and names the missing fields', () => {
  const result = run('validate-mcp-discovery.mjs', {
    'public/.well-known/mcp-server': '{}',
    'public/mcp/server-card': '{}',
    'scripts/lib/mcp-server-card.schema.json': '{}',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /mcp_version is required/);
  assert.match(result.stderr, /endpoint is required/);
});
