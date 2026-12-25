import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const REPO = fileURLToPath(new URL('../..', import.meta.url));

const WORKERS = [
  {
    dockerfile: 'agents/steward/Dockerfile',
    entries: [
      'agents/steward/src/worker-hosted.ts',
      'agents/steward/src/workflows/index.ts',
      'agents/steward/src/workflows/public-audit.ts',
      'agents/steward/scripts/build-workflow-bundles.ts',
      'agents/steward/scripts/check-workflow-bundles.ts',
    ],
    watchPaths: [
      '.dockerignore',
      'package-lock.json',
      'agents/steward/Dockerfile',
      'agents/steward/package.json',
      'agents/steward/tsconfig.json',
      'agents/steward/src/**',
      '!agents/steward/src/**/CLAUDE.md',
      'agents/steward/scripts/build-workflow-bundles.ts',
      'agents/steward/scripts/check-workflow-bundles.ts',
      'agents/steward/scripts/review-look.mjs',
      'agents/steward/scripts/vale-pin.mjs',
      'agents/steward/scripts/lib/style-diff.mjs',
      'agents/steward/tests/fixtures/histories/phase1c-build-audit.json',
      'agents/steward/tests/fixtures/histories/stage3-audit-site-fanout.json',
      'agents/steward/tests/fixtures/histories/workflow-ids.json',
    ],
  },
  {
    dockerfile: 'agents/consultant/Dockerfile',
    entries: ['agents/consultant/src/worker.ts', 'agents/consultant/src/sdk-compat.ts', 'agents/consultant/src/agent.ts'],
    watchPaths: [
      '.dockerignore',
      'package-lock.json',
      'agents/consultant/Dockerfile',
      'agents/consultant/package.json',
      'agents/consultant/tsconfig.json',
      'agents/consultant/src/**',
    ],
  },
];

const ITS_CHANGES_REACH_THE_LOCKFILE = ['package.json'];

const slashed = (file) => file.replaceAll('\\', '/');

/** @param {string} dockerfile */
function copiedInto(dockerfile) {
  return readFileSync(join(REPO, dockerfile), 'utf8')
    .replaceAll('\r\n', '\n')
    .replaceAll('\\\n', ' ')
    .split('\n')
    .filter((line) => line.startsWith('COPY '))
    .flatMap((line) => line.split(/\s+/).slice(1).filter((word) => !word.startsWith('--')).slice(0, -1));
}

/**
 * @param {string[]} copied
 * @param {string} file
 */
const isCopied = (copied, file) => copied.some((source) => (source.endsWith('/') ? file.startsWith(source) : file === source));

/**
 * @param {string} from
 * @param {string} specifier
 */
function moduleFile(from, specifier) {
  const target = resolve(dirname(from), specifier);
  const candidates = [target, target.replace(/\.js$/, '.ts'), target.replace(/\.mjs$/, '.mts'), `${target}.ts`, join(target, 'index.ts')];
  return candidates.find((each) => existsSync(each) && statSync(each).isFile());
}

/**
 * @param {string} file
 * @param {string} source
 */
function filesNamedBy(file, source) {
  const { outputText } = ts.transpileModule(source, {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023, allowJs: true },
  });
  const imported = ts.preProcessFile(outputText, true, true).importedFiles.map((each) => each.fileName);
  const located = [...outputText.matchAll(/new URL\(\s*(['"`])(\.{1,2}\/[^'"`$]+)\1,\s*import\.meta\.url/g)].map((match) => match[2]);
  return [...imported, ...located].filter((name) => name.startsWith('.') && !name.includes('node_modules/'));
}

/** @param {string[]} entries */
function filesReachedFrom(entries) {
  const reached = new Map();
  const queue = entries.map((entry) => ({ file: join(REPO, entry), from: 'the image starts it' }));
  while (queue.length > 0) {
    const { file, from } = queue.shift();
    const name = slashed(relative(REPO, file));
    if (reached.has(name)) continue;
    reached.set(name, from);
    if (!/\.(ts|mts|mjs|js)$/.test(file)) continue;
    for (const specifier of filesNamedBy(file, readFileSync(file, 'utf8'))) {
      const found = moduleFile(file, specifier);
      if (found) queue.push({ file: found, from: name });
    }
  }
  return reached;
}

for (const { dockerfile, entries, watchPaths } of WORKERS) {
  const copied = copiedInto(dockerfile);

  test(`${dockerfile} copies every file its worker loads`, () => {
    const reached = filesReachedFrom(entries);
    assert.ok(reached.size > entries.length, 'the walk follows imports');
    const missing = [...reached].filter(([file]) => !isCopied(copied, file)).map(([file, from]) => `${file} (from ${from})`);
    assert.deepEqual(missing, [], `Add a COPY for each file to ${dockerfile}`);
  });

  test(`${dockerfile} copies only files whose changes redeploy the worker`, () => {
    const watched = copied.filter((source) => !ITS_CHANGES_REACH_THE_LOCKFILE.includes(source)).map((source) => (source.endsWith('/') ? `${source}**` : source));
    const listed = watchPaths.filter((pattern) => !pattern.startsWith('!'));
    assert.deepEqual(
      [...watched, dockerfile, '.dockerignore'].sort(),
      listed.sort(),
      `Change the watch paths of every Railway service that runs this image to match, then this list. A worker keeps its old code after a change to a file that is copied and not watched.`,
    );
    for (const source of copied) assert.ok(existsSync(join(REPO, source)), `${source} exists`);
  });
}

test('the walk finds a script the worker imports and one it starts by path', () => {
  const reached = filesReachedFrom(['agents/steward/src/worker-hosted.ts']);
  assert.ok(reached.has('agents/steward/scripts/vale-pin.mjs'));
  assert.ok(reached.has('agents/steward/scripts/review-look.mjs'));
});
