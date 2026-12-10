import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const WORKFLOWS = fileURLToPath(new URL('../../src/workflows/', import.meta.url));
const README = fileURLToPath(new URL('../fixtures/histories/README.md', import.meta.url));

interface Marker {
  id: string;
  name: string;
  file: string;
}

interface Exported {
  id: string;
  name: string;
  files: string[];
}

async function workflowModules(): Promise<Map<string, Record<string, unknown>>> {
  const modules = new Map<string, Record<string, unknown>>();
  for (const file of fs.readdirSync(WORKFLOWS).filter((name) => name.endsWith('.ts')).sort()) {
    modules.set(file, (await import(pathToFileURL(path.join(WORKFLOWS, file)).href)) as Record<string, unknown>);
  }
  return modules;
}

async function exportedMarkers(): Promise<Exported[]> {
  const modules = await workflowModules();
  const byBinding = new Map<string, { id: string; name: string; exporters: string[] }>();
  for (const [file, exports] of modules) {
    for (const [name, value] of Object.entries(exports)) {
      if (!name.endsWith('_PATCH') || typeof value !== 'string') continue;
      const key = `${name}=${value}`;
      const entry = byBinding.get(key) ?? { id: value, name, exporters: [] };
      entry.exporters.push(file);
      byBinding.set(key, entry);
    }
  }
  const size = (file: string) => Object.keys(modules.get(file)!).length;
  return [...byBinding.values()].map(({ id, name, exporters }) => {
    const fewest = Math.min(...exporters.map(size));
    return { id, name, files: exporters.filter((file) => size(file) === fewest) };
  });
}

function tableMarkers(): Marker[] {
  const text = fs.readFileSync(README, 'utf8');
  const after = text.split('\n## Patch markers\n')[1];
  assert.ok(after, 'the fixtures README has a "## Patch markers" section');
  const section = after.split('\n## ')[0].split('\n### ')[0];
  return section
    .split('\n')
    .filter((line) => line.startsWith('| `'))
    .map((line) => {
      const cells = line.match(/^\| `([^`]+)` \(`([A-Z0-9_]+)`\) \| `([^`]+)` \|/);
      assert.ok(cells, `a patch-marker row reads as id, constant and file: ${line.slice(0, 100)}`);
      return { id: cells[1], name: cells[2], file: cells[3] };
    });
}

function duplicates(ids: string[]): string[] {
  return [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
}

test('every exported patch marker has a row in the fixtures README, and every row an exported marker', async () => {
  const exported = new Set((await exportedMarkers()).map((marker) => marker.id));
  const tabled = new Set(tableMarkers().map((marker) => marker.id));
  assert.ok(exported.size > 0, 'the workflow files export patch markers');
  assert.deepEqual([...exported].filter((id) => !tabled.has(id)).sort(), [], 'exported markers with no README row');
  assert.deepEqual([...tabled].filter((id) => !exported.has(id)).sort(), [], 'README rows with no exported marker');
});

test('each README row names the constant and the workflow file that export its id', async () => {
  const exported = new Map((await exportedMarkers()).map((marker) => [marker.id, marker]));
  for (const row of tableMarkers()) {
    const marker = exported.get(row.id);
    if (!marker) continue;
    assert.equal(row.name, marker.name, `the constant named in the row for ${row.id}`);
    assert.ok(marker.files.includes(row.file), `the row for ${row.id} names ${row.file}; the constant is declared in ${marker.files.join(' or ')}`);
  }
});

const STEWARD = fileURLToPath(new URL('../../', import.meta.url));
const UNREPLAYED = 'None: lifecycle test';

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function lifecycleGuards(): { id: string; file: string; names: string[] }[] {
  const section = fs.readFileSync(README, 'utf8').split('\n## Patch markers\n')[1].split('\n## ')[0].split('\n### ')[0];
  return section
    .split('\n')
    .filter((line) => line.startsWith('| `'))
    .map((line) => ({ id: line.match(/^\| `([^`]+)`/)![1], held: line.split(' | ')[3] }))
    .filter(({ held }) => held.startsWith(UNREPLAYED))
    .map(({ id, held }) => {
      const file = held.match(/`(tests\/workflows\/[^`]+\.test\.ts)`/);
      assert.ok(file, `the row for ${id} names the lifecycle test file that guards it`);
      return { id, file: file[1], names: [...held.matchAll(/"([^"]+)"/g)].map((match) => match[1]) };
    });
}

test('each lifecycle test a marker row quotes is declared once in the test file the row names', () => {
  const guards = lifecycleGuards();
  assert.ok(guards.length > 0, 'some rows name a lifecycle test instead of a fixture');
  for (const { id, file, names } of guards) {
    assert.ok(names.length > 0, `the row for ${id} quotes at least one test name`);
    const source = fs.readFileSync(path.join(STEWARD, file), 'utf8');
    for (const name of names) {
      const declared = source.match(new RegExp(`\\b(?:it|test)(?:\\.\\w+)?\\(\\s*['"\`]${escapeRegExp(name)}['"\`]`, 'g')) ?? [];
      assert.equal(declared.length, 1, `the row for ${id} quotes "${name}", declared ${declared.length} times in ${file}`);
    }
  }
});

test('no patch id appears twice, in the README table or among the exported markers', async () => {
  assert.deepEqual(duplicates(tableMarkers().map((marker) => marker.id)), [], 'ids with two README rows');
  assert.deepEqual(duplicates((await exportedMarkers()).map((marker) => marker.id)), [], 'ids exported by two constants');
});
