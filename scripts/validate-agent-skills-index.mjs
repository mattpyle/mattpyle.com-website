import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate } from './lib/json-schema.mjs';
import {
  MAX_DESCRIPTION_LENGTH,
  SKILLS_INDEX_PATH,
  SKILLS_SCHEMA_URI,
  digestOf,
  isValidSkillName,
  normaliseSkillBody,
  parseSkillFrontmatter,
  skillUrlFor,
} from '../src/lib/agent-skills.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const SCHEMA_PATH = join(root, 'scripts', 'lib', 'agent-skills-index.schema.json');

// platform: the local server reads dist/client and Vercel deploys .vercel/output/static, so check both.
const OUTPUT_ROOTS = [join(root, 'dist', 'client'), join(root, '.vercel', 'output', 'static')].filter(
  (dir) => {
    try {
      return statSync(dir).isDirectory();
    } catch {
      return false;
    }
  }
);

export function readSchema(path = SCHEMA_PATH) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function outputPathFor(outputRoot, url) {
  return join(outputRoot, ...url.slice(1).split('/'));
}

/**
 * @param {object} index
 * @param {object} schema
 * @param {string[]} outputRoots
 * @returns {string[]}
 */
export function validateSkillsIndex(index, schema, outputRoots) {
  const errors = validate(index, schema, schema, '', []);

  if (index.$schema !== SKILLS_SCHEMA_URI) {
    errors.push(`$schema: this build implements ${SKILLS_SCHEMA_URI}, index claims ${JSON.stringify(index.$schema)}`);
  }

  const skills = Array.isArray(index.skills) ? index.skills : [];
  if (skills.length === 0) {
    errors.push('skills: an index that lists nothing is worse than no index at all');
  }

  const seen = new Set();
  for (const [position, skill] of skills.entries()) {
    const where = `skills[${position}]`;
    const name = typeof skill?.name === 'string' ? skill.name : '';

    if (!isValidSkillName(name)) {
      errors.push(`${where}.name: ${JSON.stringify(skill?.name)} is not a valid Agent Skills name`);
      continue;
    }
    if (seen.has(name)) {
      errors.push(`${where}.name: "${name}" is listed more than once`);
      continue;
    }
    seen.add(name);

    if (skill.type !== 'skill-md') {
      errors.push(`${where}.type: only "skill-md" is published by this site, found ${JSON.stringify(skill.type)}`);
      continue;
    }

    const expectedUrl = skillUrlFor(name);
    if (skill.url !== expectedUrl) {
      errors.push(`${where}.url: expected ${expectedUrl}, got ${JSON.stringify(skill.url)}`);
      continue;
    }

    for (const outputRoot of outputRoots) {
      const label = outputRoot.slice(root.length).replace(/\\/g, '/');
      const file = outputPathFor(outputRoot, skill.url);

      if (!existsSync(file)) {
        errors.push(`${where}: ${skill.url} did not build — nothing at ${label}${skill.url}`);
        continue;
      }

      const raw = readFileSync(file, 'utf8');
      if (raw.trim() === '') {
        errors.push(`${where}: ${skill.url} built empty in ${label}`);
        continue;
      }

      const actualDigest = digestOf(raw);
      if (actualDigest !== skill.digest) {
        errors.push(
          `${where}.digest: ${label}${skill.url} hashes to ${actualDigest}, index claims ${skill.digest}`
        );
      }

      let frontmatter;
      try {
        frontmatter = parseSkillFrontmatter(normaliseSkillBody(raw), `${label}${skill.url}`);
      } catch (error) {
        errors.push(`${where}: ${error.message}`);
        continue;
      }

      if (frontmatter.name !== name) {
        errors.push(`${where}: the artifact's frontmatter name is "${frontmatter.name}", the index calls it "${name}"`);
      }
      if (frontmatter.description !== skill.description) {
        errors.push(`${where}.description: does not match the artifact's frontmatter description`);
      }
    }

    if (typeof skill.description === 'string' && [...skill.description].length > MAX_DESCRIPTION_LENGTH) {
      errors.push(`${where}.description: over the ${MAX_DESCRIPTION_LENGTH} character limit`);
    }
  }

  return errors;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (OUTPUT_ROOTS.length === 0) {
    console.error('validate-agent-skills-index: no build output found — run `astro build` first.');
    process.exit(1);
  }

  const failures = [];
  const indexes = [];

  for (const outputRoot of OUTPUT_ROOTS) {
    const label = outputRoot.slice(root.length).replace(/\\/g, '/');
    const file = outputPathFor(outputRoot, SKILLS_INDEX_PATH);
    if (!existsSync(file)) {
      failures.push(`${SKILLS_INDEX_PATH} did not build — nothing at ${label}${SKILLS_INDEX_PATH}`);
      continue;
    }
    try {
      indexes.push(JSON.parse(readFileSync(file, 'utf8')));
    } catch (error) {
      failures.push(`${label}${SKILLS_INDEX_PATH}: not parseable JSON — ${error.message}`);
    }
  }

  if (indexes.length > 0) {
    failures.push(...validateSkillsIndex(indexes[0], readSchema(), OUTPUT_ROOTS));
    for (const other of indexes.slice(1)) {
      if (JSON.stringify(other) !== JSON.stringify(indexes[0])) {
        failures.push('the two output roots hold different indexes');
      }
    }
  }

  if (failures.length > 0) {
    console.error('Agent Skills index validation failed:');
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exit(1);
  }

  const count = indexes[0].skills.length;
  console.log(
    `[agent-skills] ${SKILLS_INDEX_PATH} conforms to RFC v0.2.0; ` +
      `${count} skill${count === 1 ? '' : 's'} verified against the built artifacts in ${OUTPUT_ROOTS.length} output root(s)`
  );
}
