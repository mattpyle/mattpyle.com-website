import { config } from '../../middleware.ts';

/** @returns {string[]} */
export function matcherEntries() {
  return [...config.matcher];
}
