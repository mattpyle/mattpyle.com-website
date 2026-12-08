import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBrokenContentReferences } from './lib/content-references.mjs';

const root = dirname(fileURLToPath(new URL('../package.json', import.meta.url)));
const failures = findBrokenContentReferences({ root, contentRoot: join(root, 'src', 'content') });

if (failures.length > 0) {
  console.error('validate-content-references: a content entry references a file that is not there:\n');
  for (const failure of failures) console.error(`  - ${failure}\n`);
  console.error('  Fix the path in the frontmatter above. Astro fails on this too, but reports the');
  console.error('  bad value without saying which entry wrote it.');
  process.exit(1);
}

console.log('validate-content-references: every relative frontmatter path resolves, with the casing on disk.');
