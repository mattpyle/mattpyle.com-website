import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findPublishedPlaceholders } from './lib/placeholders.mjs';

const root = dirname(fileURLToPath(new URL('../package.json', import.meta.url)));
const failures = findPublishedPlaceholders({
  root,
  // hazard: list every collection with a draft field here; an unlisted collection is never checked.
  directories: ['writing', 'changelog'].map((name) => join(root, 'src', 'content', name)),
});

if (failures.length > 0) {
  console.error('validate-placeholders: a published entry still holds a scaffold placeholder:\n');
  for (const failure of failures) console.error(`  - ${failure}`);
  console.error('\n  A draft may hold them. A published entry would show them on the page.');
  process.exit(1);
}

console.log('validate-placeholders: no published writing or changelog entry holds a scaffold placeholder.');
