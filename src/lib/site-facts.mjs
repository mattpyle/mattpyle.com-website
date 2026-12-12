import { readSkills } from './agent-skills.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const ARD_PATH = 'public/.well-known/ard.json';

/**
 * @param {string} root
 */
export function readArdManifest(root) {
  return JSON.parse(readFileSync(join(root, ARD_PATH), 'utf8'));
}

/**
 * @param {string} root
 */
export function readArdEntryCount(root) {
  return readArdManifest(root).entries.length;
}

/**
 * @param {string} root
 */
export function readSiteFacts(root) {
  return { skills: readSkills(), ardEntryCount: readArdEntryCount(root) };
}
