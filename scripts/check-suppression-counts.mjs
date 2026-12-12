import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const SUPPRESSION_FILES = [
  'eslint-suppressions.json',
  'agents/steward/eslint-suppressions.json',
  'stylelint-suppressions.json',
  'agents/steward/stylelint-suppressions.json',
];

/**
 * @param {string | null} source
 * @returns {Record<string, number>}
 */
export function countSuppressions(source) {
  const totals = {};
  if (source === null) return totals;
  for (const rules of Object.values(JSON.parse(source))) {
    for (const [rule, { count }] of Object.entries(rules)) totals[rule] = (totals[rule] ?? 0) + count;
  }
  return totals;
}

/**
 * @param {Record<string, Record<string, number>>} base
 * @param {Record<string, Record<string, number>>} head
 * @returns {string[]}
 */
export function raisedCounts(base, head) {
  return SUPPRESSION_FILES.flatMap((file) =>
    Object.entries(head[file] ?? {})
      .filter(([rule, count]) => count > (base[file]?.[rule] ?? 0))
      .map(([rule, count]) => `${file}: ${rule}: ${base[file]?.[rule] ?? 0} at the base, ${count} now`),
  );
}

function fail(message) {
  console.error(`check-suppression-counts: ${message}`);
  process.exit(1);
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });

/** @param {string} ref */
function listAtBase(ref) {
  try {
    return git('ls-tree', '-r', '--name-only', '--full-tree', ref, '--', ...SUPPRESSION_FILES).split('\n');
  } catch {
    return fail(`cannot read the base ${ref}, so nothing was compared.`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const ref = process.argv[2];
  if (!ref) {
    console.error('usage: node scripts/check-suppression-counts.mjs <base-ref>');
    process.exit(2);
  }
  const listed = listAtBase(ref);
  const missing = SUPPRESSION_FILES.filter((file) => !existsSync(file));
  if (missing.length > 0) fail(`named in SUPPRESSION_FILES and missing: ${missing.join(', ')}`);
  const base = {};
  const head = {};
  for (const file of SUPPRESSION_FILES) {
    base[file] = countSuppressions(listed.includes(file) ? git('show', `${ref}:${file}`) : null);
    head[file] = countSuppressions(readFileSync(file, 'utf8'));
  }
  const raised = raisedCounts(base, head);
  if (raised.length > 0) {
    console.error('check-suppression-counts: a suppression count may only fall. These rose:');
    for (const line of raised) console.error(`  ${line}`);
    process.exit(1);
  }
  for (const file of SUPPRESSION_FILES) {
    const total = (rules) => Object.values(rules).reduce((sum, count) => sum + count, 0);
    console.log(`${file}: ${total(base[file])} at the base, ${total(head[file])} now`);
  }
}
