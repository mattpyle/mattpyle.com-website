import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readSkills, skillUrlFor } from '../src/lib/agent-skills.mjs';

const DOCUMENT = fileURLToPath(new URL('../public/.well-known/ard.json', import.meta.url));
const AGENT_CARD = fileURLToPath(new URL('../public/.well-known/agent-card.json', import.meta.url));
const ORIGIN = 'https://www.mattpyle.com';
const PUBLISHER = 'mattpyle.com';

const IDENTIFIER_PATTERN = /^urn:air:mattpyle\.com(?::[a-zA-Z0-9._-]+){2,}$/;

const SKILL_TYPE = 'text/markdown; profile="urn:air:agent-skills"';

const SPEC_VERSION = '1.0';

const failures = [];

let manifest;
try {
  manifest = JSON.parse(readFileSync(DOCUMENT, 'utf8'));
} catch (error) {
  console.error(`✗ /.well-known/ard.json is not valid JSON: ${error.message}`);
  process.exit(1);
}

if (manifest.specVersion !== SPEC_VERSION) {
  failures.push(
    `specVersion must be ${JSON.stringify(SPEC_VERSION)}, the ai-catalog data model version the predecessor envelope pins; found ${JSON.stringify(manifest.specVersion)}`
  );
}

const entries = Array.isArray(manifest.entries) ? manifest.entries : [];
if (entries.length === 0) {
  failures.push('entries must be a non-empty array (§5.1)');
}

for (const [index, entry] of entries.entries()) {
  const where = entry?.identifier ?? `entries[${index}]`;

  if (!IDENTIFIER_PATTERN.test(entry?.identifier ?? '')) {
    failures.push(`[${where}] identifier must be urn:air:${PUBLISHER}:<namespace>:<name> (Appendix C)`);
  }
  for (const field of ['displayName', 'type']) {
    if (typeof entry?.[field] !== 'string' || entry[field].length === 0) {
      failures.push(`[${where}] ${field} is required and must be a non-empty string (§4.2)`);
    }
  }

  const hasUrl = typeof entry?.url === 'string';
  const hasData = entry?.data !== undefined;
  if (hasUrl === hasData) {
    failures.push(`[${where}] must carry exactly one of url or data (§4.3)`);
  }
  if (hasUrl && !entry.url.startsWith(`${ORIGIN}/`)) {
    failures.push(`[${where}] url must be an absolute URL on ${ORIGIN}; found ${JSON.stringify(entry.url)}`);
  }

  const queries = entry?.representativeQueries;
  if (!Array.isArray(queries) || queries.length < 2 || queries.length > 5) {
    failures.push(`[${where}] representativeQueries must hold 2 to 5 examples (§4.2, §D.2); found ${Array.isArray(queries) ? queries.length : 'none'}`);
  }
}

const skillEntries = entries.filter((entry) => String(entry?.identifier ?? '').includes(':skill:'));
const expectedSkillUrls = readSkills().map((skill) => `${ORIGIN}${skillUrlFor(skill.name)}`);
const foundSkillUrls = skillEntries.map((entry) => entry.url);

if (JSON.stringify([...foundSkillUrls].sort()) !== JSON.stringify([...expectedSkillUrls].sort())) {
  failures.push(
    `the skill entries must be the published skills — expected ${JSON.stringify(expectedSkillUrls.sort())}, found ${JSON.stringify([...foundSkillUrls].sort())}`
  );
}

for (const entry of skillEntries) {
  if (entry.type !== SKILL_TYPE) {
    failures.push(
      `[${entry.identifier}] type must be ${SKILL_TYPE}, the markdown skill type both the spec and Lighthouse's ard-schema audit accept. Found ${JSON.stringify(entry.type)}`
    );
  }
}

const a2aEntries = entries.filter((entry) => entry?.type === 'application/a2a-agent-card+json');
if (a2aEntries.length !== 1) {
  failures.push(`expected exactly one A2A Agent Card entry; found ${a2aEntries.length}`);
} else {
  const cardSkills = (JSON.parse(readFileSync(AGENT_CARD, 'utf8')).skills ?? []).map((skill) => skill.id);
  const capabilities = Array.isArray(a2aEntries[0].capabilities) ? a2aEntries[0].capabilities : [];
  if (JSON.stringify([...capabilities].sort()) !== JSON.stringify([...cardSkills].sort())) {
    failures.push(
      `[${a2aEntries[0].identifier}] capabilities must equal the Agent Card's skill ids — expected ${JSON.stringify(cardSkills)}, found ${JSON.stringify(capabilities)}`
    );
  }
}

if (failures.length > 0) {
  console.error('✗ /.well-known/ard.json is invalid:');
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}

console.log(
  `✓ /.well-known/ard.json conforms to ARD v0.91; ${entries.length} entries, ${skillEntries.length} tracking the skills index`
);
