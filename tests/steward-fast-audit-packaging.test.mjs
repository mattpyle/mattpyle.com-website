import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const stewardRoot = path.join(repoRoot, 'agents', 'steward');

const stewardPackage = JSON.parse(readFileSync(path.join(stewardRoot, 'package.json'), 'utf8'));

const FORBIDDEN = ['@temporalio/', 'chrome-launcher', 'lighthouse', '@axe-core/', '@anthropic-ai/'];

function specifiersIn(file, source) {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.ESNext, true);
  const found = new Set();

  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const typeOnly = node.importClause?.isTypeOnly || node.isTypeOnly;
      if (!typeOnly) found.add(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      found.add(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };

  visit(parsed);
  return [...found];
}

function resolveRelative(fromFile, specifier) {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [base.replace(/\.js$/, '.ts'), base, `${base}.ts`, path.join(base, 'index.ts')];
  for (const candidate of candidates) {
    try {
      readFileSync(candidate, 'utf8');
      return candidate;
    } catch {
    }
  }
  throw new Error(`${path.relative(repoRoot, fromFile)} imports "${specifier}", which resolves to nothing`);
}

function walk(entry) {
  const files = new Set();
  const packages = new Map();
  const queue = [entry];

  while (queue.length > 0) {
    const file = queue.pop();
    if (files.has(file)) continue;
    files.add(file);
    for (const specifier of specifiersIn(file, readFileSync(file, 'utf8'))) {
      if (specifier.startsWith('.')) {
        queue.push(resolveRelative(file, specifier));
        continue;
      }
      if (!packages.has(specifier)) packages.set(specifier, path.relative(repoRoot, file));
    }
  }
  return { files, packages };
}

const entry = path.join(stewardRoot, stewardPackage.exports['./agent-audit/fast'].default);
const graph = walk(entry);

test('the package publishes exactly the two entries the /mcp function needs', () => {
  assert.deepEqual(Object.keys(stewardPackage.exports), [
    './agent-audit/fast',
    './agent-audit/deep-contract',
  ]);
});

test('nothing in the fast tier reaches Temporal, Chrome, Lighthouse or axe', () => {
  const offenders = [...graph.packages].filter(([name]) =>
    FORBIDDEN.some((forbidden) => name === forbidden || name.startsWith(forbidden)),
  );
  assert.deepEqual(
    offenders,
    [],
    `the /mcp function's import graph must not reach these: ${offenders
      .map(([name, from]) => `${name} (imported by ${from})`)
      .join(', ')}`,
  );
});

test('the fast tier imports only the packages it is expected to', () => {
  const allowed = new Set(['undici']);
  const unexpected = [...graph.packages.keys()].filter(
    (name) => !name.startsWith('node:') && !allowed.has(name),
  );
  assert.deepEqual(
    unexpected,
    [],
    'a new package in the fast tier ships to the /mcp function; add it here deliberately',
  );
});

test('deep.ts is not in the graph at all', () => {
  assert.ok(existsSync(path.join(stewardRoot, 'src', 'lib', 'agent-audit', 'deep.ts')), 'found no deep.ts to keep out of the graph');
  const deep = [...graph.files].filter((file) => path.basename(file) === 'deep.ts');
  assert.deepEqual(deep.map((file) => path.relative(repoRoot, file)), []);
});
