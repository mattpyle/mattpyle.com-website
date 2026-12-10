import { fileURLToPath } from 'node:url';
import { llmsPageLines, llmsResourceLines } from '../../src/lib/agent-lists.mjs';
import { readSiteFacts } from '../../src/lib/site-facts.mjs';

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));

export const siteFacts = () => readSiteFacts(ROOT);

/**
 * @param {string} [base]
 */
export function llmsLists(base = 'https://www.mattpyle.com') {
  return { pages: llmsPageLines(base), resources: llmsResourceLines(base, siteFacts()) };
}

/**
 * @param {string} [base]
 */
export function llmsListText(base) {
  const { pages, resources } = llmsLists(base);
  return [...pages, ...resources].join('\n');
}
