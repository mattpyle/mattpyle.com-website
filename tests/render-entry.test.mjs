import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { RENDER_CONFIG, renderEntryPath } from '../scripts/lib/render-entry.mjs';

function output(t, { config, entry } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'render-entry-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, content) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  const folder = dirname(join(root, RENDER_CONFIG));
  if (config !== undefined) write(join(root, RENDER_CONFIG), config);
  if (entry) write(join(folder, entry), '');
  return { root, folder, configPath: join(root, RENDER_CONFIG) };
}

const naming = (path) => (error) => error.message.includes(path);

test('the entry is the one the function config names', (t) => {
  const { root, folder } = output(t, { config: '{"handler":"any/where/entry.mjs"}', entry: 'any/where/entry.mjs' });
  assert.equal(renderEntryPath(root), join(folder, 'any/where/entry.mjs'));
});

test('a missing config, or one with no handler, fails with the config path', (t) => {
  for (const config of [undefined, '{}', 'not json']) {
    const { root, configPath } = output(t, { config });
    assert.throws(() => renderEntryPath(root), naming(configPath), String(config));
  }
});

test('a handler that points at no file fails with the entry path', (t) => {
  const { root, folder } = output(t, { config: '{"handler":"gone/entry.mjs"}' });
  assert.throws(() => renderEntryPath(root), naming(join(folder, 'gone/entry.mjs')));
});
