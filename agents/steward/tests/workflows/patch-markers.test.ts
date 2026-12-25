import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const WORKFLOWS = fileURLToPath(new URL('../../src/workflows/', import.meta.url));

async function patchConstants(): Promise<Map<string, Set<string>>> {
  const namesOfId = new Map<string, Set<string>>();
  for (const file of fs.readdirSync(WORKFLOWS).filter((name) => name.endsWith('.ts'))) {
    const exports = (await import(pathToFileURL(path.join(WORKFLOWS, file)).href)) as Record<string, unknown>;
    for (const [name, id] of Object.entries(exports)) {
      if (!name.endsWith('_PATCH') || typeof id !== 'string') continue;
      namesOfId.set(id, (namesOfId.get(id) ?? new Set()).add(name));
    }
  }
  return namesOfId;
}

test('no two patches share an id, or a run that holds one marker takes the new code of both', async () => {
  const constants = await patchConstants();
  assert.ok(constants.size > 0, 'the workflow files export patch constants');
  assert.deepEqual([...constants].filter(([, names]) => names.size > 1).map(([id, names]) => `${id}: ${[...names].join(', ')}`), []);
});
