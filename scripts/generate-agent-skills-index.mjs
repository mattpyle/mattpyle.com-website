import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSkillsIndex } from '../src/lib/agent-skills.mjs';

export const INDEX_PATH = fileURLToPath(
  new URL('../src/data/agent-skills-index.json', import.meta.url)
);

export function writeSkillsIndex(path = INDEX_PATH) {
  const next = `${JSON.stringify(buildSkillsIndex(), null, 2)}\n`;
  let current = null;
  try {
    current = readFileSync(path, 'utf8');
  } catch {
  }
  if (current === next) return false;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, next, 'utf8');
  return true;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const changed = writeSkillsIndex();
  console.log(`[agent-skills] ${changed ? 'wrote' : 'unchanged'} src/data/agent-skills-index.json`);
}
