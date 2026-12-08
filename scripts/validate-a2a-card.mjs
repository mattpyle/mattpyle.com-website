import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { validate } from './lib/json-schema.mjs';
import { SKILL_IDS } from '../src/lib/a2a-audit-skill.mjs';
import { PRODUCTION_ORIGIN } from '../src/data/site-origin.mjs';

const CARD_PATH = fileURLToPath(new URL('../public/.well-known/agent-card.json', import.meta.url));
const SCHEMA_PATH = fileURLToPath(new URL('./lib/a2a-agent-card.schema.json', import.meta.url));

/**
 * @param {object} card
 * @param {object} schema
 * @param {{ origin?: string }} [options]
 */
export function validateAgentCard(card, schema, { origin = PRODUCTION_ORIGIN } = {}) {
  const errors = validate(card, schema, schema, '', []);

  const jsonrpc = (card.supportedInterfaces ?? []).filter(
    (entry) => entry.protocolBinding === 'JSONRPC'
  );
  if (jsonrpc.length !== 1) {
    errors.push(`supportedInterfaces: expected exactly one JSONRPC interface, found ${jsonrpc.length}`);
  } else {
    if (jsonrpc[0].url !== `${origin}/a2a`) {
      errors.push(`supportedInterfaces[0].url: expected ${origin}/a2a, got ${jsonrpc[0].url}`);
    }
    if (jsonrpc[0].protocolVersion !== '1.0') {
      errors.push(`supportedInterfaces[0].protocolVersion: expected "1.0", got ${JSON.stringify(jsonrpc[0].protocolVersion)}`);
    }
  }

  for (const [name, value] of Object.entries(card.capabilities ?? {})) {
    if (name === 'streaming') {
      if (value !== true) errors.push('capabilities.streaming: the responder answers SendStreamingMessage; must be true');
    } else if (value !== false) {
      errors.push(`capabilities.${name}: the responder does not implement this; must be false`);
    }
  }
  if (card.capabilities?.streaming === undefined) {
    errors.push('capabilities.streaming: the responder answers SendStreamingMessage; must be true');
  }

  const declared = (card.skills ?? []).map((skill) => skill.id);
  if (declared.join(',') !== [...SKILL_IDS].join(',')) {
    errors.push(`skills: expected exactly [${[...SKILL_IDS].join(', ')}], found [${declared.join(', ')}]`);
  }

  return errors;
}

export function readCard(path = CARD_PATH) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function readSchema(path = SCHEMA_PATH) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const errors = validateAgentCard(readCard(), readSchema());
  if (errors.length > 0) {
    console.error('Agent Card validation failed:');
    for (const error of errors) console.error(`  - ${error}`);
    process.exit(1);
  }
  console.log('[a2a-card] public/.well-known/agent-card.json conforms to the A2A 1.0 schema');
}
