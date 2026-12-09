import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const SUPPRESSION_FILES = [
  'eslint-suppressions.json',
  'agents/steward/eslint-suppressions.json',
  'stylelint-suppressions.json',
  'agents/steward/stylelint-suppressions.json',
];

/** @param {string | null} source */
export function countSuppressions(source) {
  if (source === null) return 0;
  let total = 0;
  for (const rules of Object.values(JSON.parse(source))) {
    for (const { count } of Object.values(rules)) total += count;
  }
  return total;
}

/**
 * @param {Record<string, number>} base
 * @param {Record<string, number>} head
 * @returns {string[]}
 */
export function raisedCounts(base, head) {
  return SUPPRESSION_FILES.filter((file) => head[file] > base[file]).map(
    (file) => `${file}: ${base[file]} at the base, ${head[file]} now`,
  );
}

/** @param {string} ref */
function readAtBase(ref, file) {
  try {
    return execFileSync('git', ['show', `${ref}:${file}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const ref = process.argv[2];
  if (!ref) {
    console.error('usage: node scripts/check-suppression-counts.mjs <base-ref>');
    process.exit(2);
  }
  const base = {};
  const head = {};
  for (const file of SUPPRESSION_FILES) {
    base[file] = countSuppressions(readAtBase(ref, file));
    head[file] = countSuppressions(existsSync(file) ? readFileSync(file, 'utf8') : null);
  }
  if (Object.values(base).every((count) => count === 0)) {
    console.error(`check-suppression-counts: no suppression file holds a count at ${ref}, so nothing was compared.`);
    process.exit(1);
  }
  const raised = raisedCounts(base, head);
  if (raised.length > 0) {
    console.error('check-suppression-counts: a suppression count may only fall. These rose:');
    for (const line of raised) console.error(`  ${line}`);
    process.exit(1);
  }
  for (const file of SUPPRESSION_FILES) console.log(`${file}: ${base[file]} at the base, ${head[file]} now`);
}

// plant: a prose comment the rule does not allow
