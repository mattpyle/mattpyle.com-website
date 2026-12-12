import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { ESLint } from 'eslint';
import { stylelintCommentPattern } from '../../lint/comment-allow-list.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const eslint = new ESLint({ cwd: ROOT });

async function violations(filePath, text) {
  const [result] = await eslint.lintText(text, { filePath: `${ROOT}${filePath}` });
  return result.messages.filter((message) => message.ruleId === 'comments/comment-allow-list');
}

const FOLDERS = [
  ['src', 'src/lib/probe.mjs'],
  ['src (TypeScript)', 'src/lib/probe.ts'],
  ['scripts', 'scripts/probe.mjs'],
  ['agents/consultant/src', 'agents/consultant/src/probe.ts'],
  ['agents/steward/src', 'agents/steward/src/lib/probe.ts'],
  ['agents/steward/src/workflows', 'agents/steward/src/workflows/probe.ts'],
];

for (const [folder, file] of FOLDERS) {
  test(`${folder}: a plain line comment fails`, async () => {
    assert.equal((await violations(file, '// explains the code\nexport const a = 1;\n')).length, 1);
  });

  test(`${folder}: a multi-line block comment fails`, async () => {
    assert.equal((await violations(file, '/*\n * two lines\n */\nexport const a = 1;\n')).length, 1);
  });

  test(`${folder}: the five kinds pass`, async () => {
    const source = [
      '// platform: Node 24 reads the flag as a string.',
      '// https://example.com/spec#section',
      '// @ts-expect-error the type is wrong upstream',
      '// hazard: add role="status" after the idle text is set, or the load swap is announced.',
      'export const a = 1;',
      '',
    ].join('\n');
    assert.equal((await violations(file, source)).length, 0);
  });
}

const TYPED = FOLDERS.filter(([, file]) => file.endsWith('.ts'));

for (const [folder, file] of TYPED) {
  test(`${folder}: a one-line JSDoc on a Props field fails`, async () => {
    const source = 'interface Props {\n  /** The width in pixels. */\n  width: number;\n}\n';
    assert.equal((await violations(file, source)).length, 1);
  });

  test(`${folder}: a one-line JSDoc on a field of another interface fails`, async () => {
    const source = 'export interface Shape {\n  /** The width in pixels. */\n  width: number;\n}\n';
    assert.equal((await violations(file, source)).length, 1);
  });

  test(`${folder}: a one-line JSDoc on a type literal property fails`, async () => {
    const source = 'export type Shape = {\n  /** The width in pixels. */\n  width: number;\n};\n';
    assert.equal((await violations(file, source)).length, 1);
  });

  test(`${folder}: a JSDoc on a function fails`, async () => {
    const source = '/** Adds one. */\nexport function add(a: number) {\n  return a + 1;\n}\n';
    assert.equal((await violations(file, source)).length, 1);
  });
}

const SCRIPTS = ['src/lib/probe.mjs', 'src/lib/probe.js', 'scripts/probe.mjs'];

const TYPE_ONLY = [
  '/**',
  " * @import { Font } from 'fontkit'",
  ' * @typedef {Object} Row',
  ' * @property {string} name',
  ' *',
  ' * @template T',
  ' * @callback Read',
  ' * @param {Map<string, { a: number }>} rows',
  ' * @param {string} [directory]',
  " * @param {number} [limit=10]",
  ' * @param {string} options.name',
  ' * @returns {string[]}',
  ' */',
  'export const a = 1;',
  '',
].join('\n');

const block = (...lines) => ['/**', ...lines.map((line) => ` * ${line}`), ' */', 'export const a = 1;', ''].join('\n');

for (const file of SCRIPTS) {
  test(`${file}: a type-only JSDoc block passes`, async () => {
    assert.equal((await violations(file, TYPE_ONLY)).length, 0);
  });

  test(`${file}: a one-line JSDoc type passes`, async () => {
    const source = "/** @type {string | null} */\nexport let a = null;\nexport const b = /** @type {any[]} */ ([]);\n";
    assert.equal((await violations(file, source)).length, 0);
  });

  test(`${file}: prose beside a type tag fails`, async () => {
    for (const line of [
      '@param {string} source The whole file.',
      '@returns {string[]} sorted',
      '@type {string} the fence',
      'The file. @param {string} source',
      '@param {string} root @param {string} absolute',
      '@param source',
      '@deprecated',
    ]) {
      assert.equal((await violations(file, block(line))).length, 1, line);
    }
  });

  test(`${file}: a line of prose in a block of type tags fails`, async () => {
    assert.equal((await violations(file, block('Reads one file.', '@param {string} source'))).length, 1);
  });

  test(`${file}: a type tag outside a JSDoc block fails`, async () => {
    for (const source of ['// @type {string}\nexport const a = 1;\n', '/* @type {string} */\nexport const a = 1;\n', '/** */\nexport const a = 1;\n']) {
      assert.equal((await violations(file, source)).length, 1, source);
    }
  });
}

for (const [folder, file] of TYPED) {
  test(`${folder}: a type-only JSDoc block fails in a TypeScript file`, async () => {
    assert.equal((await violations(file, '/** @type {number} */\nexport const a = 1;\n')).length, 1);
  });
}

const LINK_LINES = [
  'https://example.com/spec#section',
  'https://github.com/mattpyle/mattpyle.com-website/issues/1',
  'http://www.w3.org/TR/WCAG22/#focus-order',
];

const PROSE_WITH_A_LINK = [
  'prose with https://example.com in it',
  'see https://example.com',
  'https://chatgpt.com. It has no `match`',
];

for (const [folder, file] of FOLDERS) {
  test(`${folder}: a line that is only a link passes`, async () => {
    for (const line of LINK_LINES) {
      assert.equal((await violations(file, `// ${line}\nexport const a = 1;\n`)).length, 0, line);
    }
  });

  test(`${folder}: prose with a URL in it fails`, async () => {
    for (const line of PROSE_WITH_A_LINK) {
      assert.equal((await violations(file, `// ${line}\nexport const a = 1;\n`)).length, 1, line);
    }
  });
}

test('the Stylelint pattern passes a line that is only a link, and no prose with a URL in it', () => {
  for (const line of LINK_LINES) assert.match(` ${line} `, stylelintCommentPattern);
  for (const line of PROSE_WITH_A_LINK) assert.doesNotMatch(` ${line} `, stylelintCommentPattern);
});

test('a hazard line that is not listed fails', async () => {
  assert.equal((await violations('src/lib/probe.mjs', '// hazard: an invented line.\nexport const a = 1;\n')).length, 1);
});

const DETERMINISM = '// determinism: patched marker x; histories before it lack it; fixture y.\nexport const a = 1;\n';

test('agents/steward/src/workflows: a determinism line passes', async () => {
  assert.equal((await violations('agents/steward/src/workflows/probe.ts', DETERMINISM)).length, 0);
});

test('agents/steward/src/workflows: a multi-line determinism comment fails', async () => {
  const source = '/*\n * determinism: line one\n * line two\n */\nexport const a = 1;\n';
  assert.equal((await violations('agents/steward/src/workflows/probe.ts', source)).length, 1);
});

for (const [folder, file] of FOLDERS.filter(([, path]) => !path.includes('/workflows/'))) {
  test(`${folder}: a determinism line fails`, async () => {
    assert.equal((await violations(file, DETERMINISM)).length, 1);
  });
}

test('Steward keeps its card identifier rule beside the allow-list', async () => {
  const [result] = await eslint.lintText('// platform: STW-1 stood here.\nexport const a = 1;\n', {
    filePath: `${ROOT}agents/steward/src/lib/probe.ts`,
  });
  assert.deepEqual(result.messages.map((message) => message.ruleId), ['history/no-history-comments']);
});

test('the lint adds no other rule to scripts or the consultant', async () => {
  for (const file of ['scripts/probe.mjs', 'agents/consultant/src/probe.ts']) {
    const [result] = await eslint.lintText('var unused = 1;\nexport const a = 1;\n', { filePath: `${ROOT}${file}` });
    assert.deepEqual(result.messages, [], file);
  }
});

test('src: a one-line JSDoc on a Props field in an .astro file fails', async () => {
  const source = '---\ninterface Props {\n  /** A note. */\n  label: string;\n}\n---\n<p>x</p>\n';
  assert.equal((await violations('src/components/Probe.astro', source)).length, 1);
});
