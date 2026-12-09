import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const SKILLS_SCHEMA_URI = 'https://schemas.agentskills.io/discovery/0.2.0/schema.json';

export const SKILLS_INDEX_PATH = '/.well-known/agent-skills/index.json';

export const SKILLS_DIR = fileURLToPath(new URL('../data/skills/', import.meta.url));

const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const MAX_DESCRIPTION_LENGTH = 1024;

/** @param {string} name */
export function isValidSkillName(name) {
  return typeof name === 'string' && name.length >= 1 && name.length <= 64 && SKILL_NAME_PATTERN.test(name);
}

export function skillUrlFor(name) {
  return `/.well-known/agent-skills/${name}/SKILL.md`;
}

/**
 * @param {string} source
 */
export function normaliseSkillBody(source) {
  const body = source.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  return body.endsWith('\n') ? body : `${body}\n`;
}

/**
 * @param {string} body
 */
export function digestOf(body) {
  return `sha256:${createHash('sha256').update(body, 'utf8').digest('hex')}`;
}

/**
 * @param {string} body
 * @param {string} where
 * @returns {{ name: string, description: string }}
 */
export function parseSkillFrontmatter(body, where) {
  const match = body.match(/^---\n([\s\S]*?)\n---\n/);
  if (!match) throw new Error(`${where}: SKILL.md must open with YAML frontmatter`);

  /** @type {Record<string, string>} */
  const fields = {};
  for (const line of match[1].split('\n')) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    const separator = line.indexOf(': ');
    if (separator === -1) {
      throw new Error(`${where}: frontmatter line is not a "key: value" pair: ${JSON.stringify(line)}`);
    }
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 2).trim();
    if (!value) throw new Error(`${where}: frontmatter key "${key}" has no value`);
    fields[key] = value;
  }

  for (const key of ['name', 'description']) {
    if (!fields[key]) throw new Error(`${where}: frontmatter is missing required key "${key}"`);
  }
  return { name: fields.name, description: fields.description };
}

/**
 * @param {string} [dir]
 * @returns {{ name: string, type: 'skill-md', description: string, url: string, digest: string, body: string, file: string }[]}
 */
export function readSkills(dir = SKILLS_DIR) {
  return readdirSync(dir)
    .filter((file) => file.endsWith('.md'))
    .sort()
    .map((file) => {
      const slug = file.slice(0, -'.md'.length);
      const where = `src/data/skills/${file}`;
      const body = normaliseSkillBody(readFileSync(`${dir}${file}`, 'utf8'));
      const { name, description } = parseSkillFrontmatter(body, where);

      if (name !== slug) {
        throw new Error(`${where}: frontmatter name "${name}" does not match the filename "${slug}"`);
      }
      if (!isValidSkillName(name)) {
        throw new Error(`${where}: "${name}" is not a valid Agent Skills name (1-64 chars, lowercase alphanumeric and single hyphens)`);
      }
      if (description.length > MAX_DESCRIPTION_LENGTH) {
        throw new Error(`${where}: description is ${description.length} characters, over the ${MAX_DESCRIPTION_LENGTH} limit`);
      }

      return {
        name,
        type: /** @type {'skill-md'} */ ('skill-md'),
        description,
        url: skillUrlFor(name),
        digest: digestOf(body),
        body,
        file,
      };
    });
}

/**
 * @param {string} description
 */
export function firstSentence(description) {
  const match = description.match(/^[\s\S]*?\.(?=\s|$)/);
  return match ? match[0] : description;
}

/**
 * @param {string} base
 * @param {{ name: string, description: string, url: string }[]} skills
 * @returns {string[]}
 */
export function formatSkillsIndexLines(base, skills) {
  const count = skills.length;
  const lines = [
    `- [Agent Skills index](${base}${SKILLS_INDEX_PATH}): the Agent Skills Discovery RFC v0.2.0 index. It lists ${count} skill${count === 1 ? '' : 's'}, each with a sha256 digest of the artifact so a client can verify what it downloaded.`,
  ];
  for (const skill of skills) {
    lines.push(`  - [${skill.name}](${base}${skill.url}): ${firstSentence(skill.description)}`);
  }
  return lines;
}

/**
 * @param {string} [dir]
 */
export function buildSkillsIndex(dir = SKILLS_DIR) {
  return {
    $schema: SKILLS_SCHEMA_URI,
    skills: readSkills(dir).map(({ name, type, description, url, digest }) => ({
      name,
      type,
      description,
      url,
      digest,
    })),
  };
}
