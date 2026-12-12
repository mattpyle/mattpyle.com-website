import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const NATIVE_TSC = 'node ../../node_modules/typescript-native/bin/tsc';

const json = (...parts) => JSON.parse(readFileSync(path.join(ROOT, ...parts), 'utf8'));
const locked = json('package-lock.json').packages;

test('every workspace type check prints and runs the native compiler by its path', () => {
  for (const workspace of json('package.json').workspaces) {
    const { typecheck } = json(workspace, 'package.json').scripts;
    assert.equal(typecheck, `${NATIVE_TSC} --version && ${NATIVE_TSC} --noEmit`, workspace);
  }
});

test('the native compiler is TypeScript 7 and the package named typescript stays on 6', () => {
  assert.equal(locked['node_modules/typescript-native'].name, 'typescript');
  assert.match(locked['node_modules/typescript-native'].version, /^7\./);
  assert.match(locked['node_modules/typescript'].version, /^6\./);
});
