import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const root = fileURLToPath(new URL('..', import.meta.url));

const DEV_ONLY_PACKAGES = ['@keystatic/astro', '@keystatic/core', '@astrojs/react'];
const DEV_ONLY_FILES = ['astro.config.dev.mjs'];

const EXTENSIONS = ['', '.mjs', '.js', '.ts', '.mts', '.json', '/index.mjs', '/index.js', '/index.ts'];

/**
 * @param {string} from
 * @param {string} specifier
 */
function resolveRelative(from, specifier) {
  const base = resolve(dirname(from), specifier);
  for (const extension of EXTENSIONS) {
    const candidate = base + extension;
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/**
 * @param {string} entry
 * @param {string} projectRoot
 */
function devOnlyImportsReachedFrom(entry, projectRoot) {
  const reached = [];
  const seen = new Set();
  const queue = [{ file: resolve(entry), via: [relative(projectRoot, resolve(entry))] }];
  while (queue.length > 0) {
    const { file, via } = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    if (!/\.(mjs|cjs|js|ts|mts)$/.test(file)) continue;
    const { importedFiles } = ts.preProcessFile(readFileSync(file, 'utf8'), true, true);
    for (const { fileName: specifier } of importedFiles) {
      const bare = !specifier.startsWith('.') && !specifier.startsWith('/');
      if (bare) {
        const name = specifier.replace(/^node:/, '');
        if (DEV_ONLY_PACKAGES.some((pkg) => name === pkg || name.startsWith(`${pkg}/`))) {
          reached.push(`${via.join(' -> ')} -> ${specifier}`);
        }
        continue;
      }
      const target = resolveRelative(file, specifier);
      if (!target) continue;
      const shown = relative(projectRoot, target).replaceAll('\\', '/');
      if (DEV_ONLY_FILES.includes(shown)) reached.push(`${via.join(' -> ')} -> ${shown}`);
      else queue.push({ file: target, via: [...via, shown] });
    }
  }
  return reached;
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
