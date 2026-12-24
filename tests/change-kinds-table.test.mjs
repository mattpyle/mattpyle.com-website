import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const PATH_LIKE = /^(?:\.?[\w-]+\/)+[\w.\[\]-]+\.(?:mjs|ts|astro|json|md|txt|yml)$/;
const FOLDER = /^(?:\.?[\w-]+\/)+$/;
const ROOT_FILE = /^(?:[A-Z][\w-]*\.md|middleware\.ts|vercel\.json)$/;
const NPM_SCRIPT = /\bnpm (?:run ([\w:-]+)|(test)\b)(?: (?:-w|--workspace) @mattpyle\/([\w-]+))?/g;

/** @param {string} markdown */
function codeTokens(markdown) {
  return [...markdown.matchAll(/`([^`\s]+)`/g)].map((match) => match[1]);
}

/** @param {string} markdown */
export function namedPaths(markdown) {
  return codeTokens(markdown).filter((token) => PATH_LIKE.test(token) || ROOT_FILE.test(token));
}

/** @param {string} markdown */
function namedFolders(markdown) {
  return codeTokens(markdown).filter((token) => FOLDER.test(token));
}

/** @param {string} markdown */
function namedScripts(markdown) {
  return [...markdown.matchAll(NPM_SCRIPT)].map(([, run, bare, workspace]) => ({
    manifest: workspace ? `agents/${workspace}/package.json` : 'package.json',
    script: run ?? bare,
  }));
}

/**
 * @param {string} file
 * @param {string[]} paths
 */
function assertAllExist(file, paths) {
  const missing = paths.filter((path) => !existsSync(`${ROOT}${path}`));
  assert.deepEqual(missing, [], `${file} names files that do not exist: ${missing.join(', ')}`);
}

test('every path CHANGE-KINDS.md names exists', () => {
  const paths = namedPaths(readFileSync(`${ROOT}CHANGE-KINDS.md`, 'utf8'));
  assert.ok(paths.length > 20, 'the table names the files that hold each surface');
  assertAllExist('CHANGE-KINDS.md', paths);
});

test('every file and folder the root CLAUDE.md names exists', () => {
  const markdown = readFileSync(`${ROOT}CLAUDE.md`, 'utf8');
  const files = namedPaths(markdown);
  const folders = namedFolders(markdown);
  assert.ok(files.length > 5 && folders.length > 0, 'the path finders read CLAUDE.md');
  assertAllExist('CLAUDE.md', [...files, ...folders]);
});

test('every npm script the root CLAUDE.md names is in its package.json', () => {
  const scripts = namedScripts(readFileSync(`${ROOT}CLAUDE.md`, 'utf8'));
  assert.ok(scripts.length > 5, 'the script finder reads CLAUDE.md');
  const missing = scripts.filter(({ manifest, script }) => !JSON.parse(readFileSync(`${ROOT}${manifest}`, 'utf8')).scripts[script]);
  assert.deepEqual(missing, [], 'CLAUDE.md names npm scripts that do not exist');
});

test('the path finders skip code and find files and folders', () => {
  assert.deepEqual(namedPaths('`src/a.mjs` and `updated:` and `llms.txt` and `x/[slug].md.ts` and `vercel.json`'), ['src/a.mjs', 'x/[slug].md.ts', 'vercel.json']);
  assert.deepEqual(namedPaths('`TESTING.md` and `/mcp` and `tests/<name>.test.mjs` and `src/components/`'), ['TESTING.md']);
  assert.deepEqual(namedFolders('`src/components/` and `/design-system` and `/path`'), ['src/components/']);
});
