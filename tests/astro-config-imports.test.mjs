import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { flaggedImportsReachedFrom } from './helpers/import-graph.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

const DEV_ONLY_PACKAGES = ['@keystatic/astro', '@keystatic/core', '@astrojs/react'];
const DEV_ONLY_FILES = ['astro.config.dev.mjs'];

/**
 * @param {string} entry
 * @param {string} projectRoot
 */
function devOnlyImportsReachedFrom(entry, projectRoot) {
  return flaggedImportsReachedFrom(entry, projectRoot, {
    flagged: (target) =>
      DEV_ONLY_PACKAGES.some((pkg) => target === pkg || target.startsWith(`${pkg}/`)) || DEV_ONLY_FILES.includes(target),
  });
}

test('the production Astro config reaches no Keystatic, React or dev config module', () => {
  assert.deepEqual(devOnlyImportsReachedFrom(join(root, 'astro.config.mjs'), root), []);
});

test('the dev config does reach what production must not, so the walk is looking in the right place', () => {
  assert.ok(devOnlyImportsReachedFrom(join(root, 'astro.config.dev.mjs'), root).length > 0);
});

test('the walk finds a static, a dynamic and a re-exported import, direct or through a helper', () => {
  const dir = mkdtempSync(join(tmpdir(), 'astro-config-imports-'));
  const write = (name, text) => {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  };
  write('entry.mjs', "import './lib/helper.mjs';\nconst later = await import('@astrojs/react');\n");
  write('lib/helper.mjs', "export { default } from '../astro.config.dev.mjs';\nimport keystatic from '@keystatic/astro';\n");
  write('astro.config.dev.mjs', 'export default {};\n');
  assert.deepEqual(devOnlyImportsReachedFrom(join(dir, 'entry.mjs'), dir), [
    'entry.mjs -> @astrojs/react',
    'entry.mjs -> lib/helper.mjs -> astro.config.dev.mjs',
    'entry.mjs -> lib/helper.mjs -> @keystatic/astro',
  ]);
});
