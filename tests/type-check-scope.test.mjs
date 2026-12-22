import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

test('the site type check reads every TypeScript file under src, dot folders included', () => {
  const { config, error } = ts.readConfigFile(path.join(ROOT, 'tsconfig.json'), ts.sys.readFile);
  assert.equal(error, undefined);
  const checked = new Set(ts.parseJsonConfigFileContent(config, ts.sys, ROOT).fileNames.map((file) => path.relative(ROOT, file)));
  const written = readdirSync(path.join(ROOT, 'src'), { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts'))
    .map((file) => path.join('src', file));
  assert.ok(written.length > 0);
  assert.deepEqual(written.filter((file) => !checked.has(file)), []);
});
