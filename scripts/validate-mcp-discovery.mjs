import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  SERVED_PROTOCOL_VERSIONS,
  SERVER_NAME,
  TOOL_NAME,
  DEEP_TOOL_NAME,
  GET_AUDIT_TOOL_NAME,
} from '../src/lib/mcp-audit-server.mjs';
import { validate } from './lib/json-schema.mjs';
import { MCP_ENDPOINT_URL } from '../src/data/site-origin.mjs';

const DOCUMENT = fileURLToPath(new URL('../public/.well-known/mcp-server', import.meta.url));
const CARD = fileURLToPath(new URL('../public/mcp/server-card', import.meta.url));
const CARD_SCHEMA = fileURLToPath(new URL('./lib/mcp-server-card.schema.json', import.meta.url));
// platform: plain Node cannot import this TypeScript module, so the version is read from its source text.
const SAFE_FETCH = fileURLToPath(
  new URL('../agents/steward/src/lib/agent-audit/safe-fetch.ts', import.meta.url)
);
const EXPECTED_CARD_NAMESPACE = 'com.mattpyle';
const REQUIRED_FIELDS = ['mcp_version', 'name', 'endpoint', 'transport'];
const TRANSPORTS = ['http', 'sse', 'stdio'];

const failures = [];

let manifest;
try {
  manifest = JSON.parse(readFileSync(DOCUMENT, 'utf8'));
} catch (error) {
  console.error(`✗ /.well-known/mcp-server is not valid JSON: ${error.message}`);
  process.exit(1);
}

for (const field of REQUIRED_FIELDS) {
  if (typeof manifest[field] !== 'string' || manifest[field].length === 0) {
    failures.push(`${field} is required and must be a non-empty string (draft §6)`);
  }
}

if (!TRANSPORTS.includes(manifest.transport)) {
  failures.push(`transport must be one of ${TRANSPORTS.join(', ')}; found ${JSON.stringify(manifest.transport)}`);
}

if (manifest.endpoint !== MCP_ENDPOINT_URL) {
  failures.push(`endpoint must be ${MCP_ENDPOINT_URL}; found ${JSON.stringify(manifest.endpoint)}`);
}

if (manifest.name !== SERVER_NAME) {
  failures.push(
    `name must match SERVER_NAME in src/lib/mcp-audit-server.mjs (${SERVER_NAME}); found ${JSON.stringify(manifest.name)}`
  );
}

const description = typeof manifest.description === 'string' ? manifest.description : '';
if (!description.includes(TOOL_NAME)) {
  failures.push(`description must name the fast tool ${TOOL_NAME}`);
}
for (const tool of [DEEP_TOOL_NAME, GET_AUDIT_TOOL_NAME]) {
  if (description.includes(tool)) {
    failures.push(`description must not advertise the deep tier; found ${tool}. Clients find it through tools/list`);
  }
}

if (failures.length > 0) {
  console.error('✗ /.well-known/mcp-server is invalid:');
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}

console.log(`✓ /.well-known/mcp-server names ${SERVER_NAME} at ${manifest.endpoint}, fast tier only`);

const cardFailures = [];

let card;
try {
  card = JSON.parse(readFileSync(CARD, 'utf8'));
} catch (error) {
  console.error(`✗ /mcp/server-card is not valid JSON: ${error.message}`);
  process.exit(1);
}

const cardSchema = JSON.parse(readFileSync(CARD_SCHEMA, 'utf8'));
cardFailures.push(...validate(card, cardSchema, cardSchema, '', []));

if (cardFailures.length === 0) {
  const remote = card.remotes?.[0];

  if (remote?.url !== MCP_ENDPOINT_URL) {
    cardFailures.push(
      `remotes[0].url must be ${MCP_ENDPOINT_URL}; found ${JSON.stringify(remote?.url)}`
    );
  }

  const expectedName = `${EXPECTED_CARD_NAMESPACE}/${SERVER_NAME}`;
  if (card.name !== expectedName) {
    cardFailures.push(
      `name must be ${expectedName}: the registry namespace, then SERVER_NAME from ` +
        `src/lib/mcp-audit-server.mjs. Found ${JSON.stringify(card.name)}`
    );
  }

  const auditVersion = readFileSync(SAFE_FETCH, 'utf8').match(
    /export const AUDIT_VERSION = '([^']+)'/
  );
  if (!auditVersion) {
    cardFailures.push(
      'AUDIT_VERSION could not be read from agents/steward/src/lib/agent-audit/safe-fetch.ts; ' +
        'the declaration moved or changed shape, and the card is no longer pinned to it'
    );
  } else if (card.version !== auditVersion[1]) {
    cardFailures.push(
      `version must match AUDIT_VERSION (${auditVersion[1]}), the version the endpoint announces ` +
        `after initialize; found ${JSON.stringify(card.version)}`
    );
  }

  const declared = remote?.supportedProtocolVersions ?? [];
  if (declared.join(',') !== SERVED_PROTOCOL_VERSIONS.join(',')) {
    cardFailures.push(
      `remotes[0].supportedProtocolVersions must be SERVED_PROTOCOL_VERSIONS from ` +
        `src/lib/mcp-audit-server.mjs (${SERVED_PROTOCOL_VERSIONS.join(', ')}); found ${declared.join(', ') || 'nothing'}`
    );
  }

  if (!card.description.includes(TOOL_NAME)) {
    cardFailures.push(`description must name the fast tool ${TOOL_NAME}`);
  }
  for (const tool of [DEEP_TOOL_NAME, GET_AUDIT_TOOL_NAME]) {
    if (card.description.includes(tool)) {
      cardFailures.push(
        `description must not advertise the deep tier; found ${tool}. Clients find it through tools/list`
      );
    }
  }
}

if (cardFailures.length > 0) {
  console.error('✗ /mcp/server-card is invalid:');
  for (const failure of cardFailures) console.error(`  - ${failure}`);
  process.exit(1);
}

console.log(`✓ /mcp/server-card names ${card.name} at ${card.remotes[0].url}, fast tier only`);
