import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC = join(ROOT, 'src');
const HELPERS_THAT_OWN_A_FLAG = new Set(['src/lib/clipboard.mjs']);

const WHY =
  'Each soft navigation brings fresh DOM and each module script runs once per document, so a script that wires on ' +
  'astro:page-load binds every element once with no flag. Only a persisted element (transition:persist) would be wired ' +
  'twice. Add document or window listeners at module load, and keep once-per-document state in a module, as ' +
  'registerToolsOnce in src/lib/webmcp-tools.mjs does.';

function sourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'content' ? [] : sourceFiles(path);
    return /\.(astro|mjs|js|ts)$/.test(entry.name) ? [path] : [];
  });
}

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function handRolledFlags(source) {
  const found = [];
  for (const [, dotted, bracketed] of source.matchAll(/\.dataset(?:\.(\w+)|\[([\w'"]+)\])\s*=\s*'true'/g)) {
    const name = dotted ?? bracketed;
    const read = dotted ? `\\.dataset\\.${name}` : `\\.dataset\\[${escape(bracketed)}\\]`;
    const guard = new RegExp(`if\\s*\\([^;{}]*${read}[^;{}]*\\)\\s*return\\b`);
    if (guard.test(source)) found.push(`dataset.${name}`);
  }
  for (const [, name] of source.matchAll(/\bwindow\.(__\w+)\s*=\s*true\b/g)) found.push(`window.${name}`);
  return found;
}

const persists = (source) => /\btransition:persist\b/.test(source);

function scan() {
  return sourceFiles(SRC).map((path) => {
    const source = readFileSync(path, 'utf8');
    return { file: relative(ROOT, path).split(sep).join('/'), flags: handRolledFlags(source), persists: persists(source) };
  });
}

test('the flag scan finds a guard and its write, and passes a state marker or a presence check', () => {
  assert.deepEqual(handRolledFlags("if (panel.dataset.wired) return;\npanel.dataset.wired = 'true';"), ['dataset.wired']);
  assert.deepEqual(
    handRolledFlags("if (el.dataset.ready === 'true') return;\nel.dataset.ready = 'true';"),
    ['dataset.ready'],
  );
  assert.deepEqual(handRolledFlags("if (b.dataset[key] === 'true') return false;\nb.dataset[key] = 'true';"), ['dataset.key']);
  assert.deepEqual(handRolledFlags('if (window.__wired) return;\nwindow.__wired = true;'), ['window.__wired']);

  assert.deepEqual(handRolledFlags("if (button.dataset) button.dataset.running = 'true';"), []);
  assert.deepEqual(handRolledFlags("runButton.dataset.running = 'true';\ndelete runButton.dataset.running;"), []);
  assert.deepEqual(handRolledFlags("if (!button.dataset.markdownUrl) return;\nbutton.dataset.state = 'copied';"), []);
});

test('no element in src persists across a soft navigation', () => {
  const offenders = scan().filter((file) => file.persists).map(({ file }) => file);
  assert.deepEqual(offenders, [], `A persisted element would be wired again on every astro:page-load. ${WHY}`);
});

test('no script in src hand-rolls a once-only flag', () => {
  const offenders = scan()
    .filter(({ file, flags }) => flags.length > 0 && !HELPERS_THAT_OWN_A_FLAG.has(file))
    .map(({ file, flags }) => `${file}: ${flags.join(', ')}`);
  assert.deepEqual(offenders, [], `A script keeps its own "wired once" flag, which guards nothing. ${WHY}`);
});
