import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  DEFAULT_MAX_PAGES,
  DEFAULT_PAGE_TIMEOUT_MS,
  MIN_PAGE_BUDGET_MS,
} from '../../src/lib/agent-audit/deep-contract.js';
import { WORK_FAULT_TYPES } from '../../src/lib/fix-attempt-faults.js';
import { FIX_WORK_OPTIONS } from '../../src/workflows/fix-attempt.js';

const srcDir = fileURLToPath(new URL('../../src/', import.meta.url));
const faultsPath = path.join(srcDir, 'lib', 'fix-attempt-faults.ts');

const DECLARED_IN: Readonly<Record<string, string>> = {
  DEFAULT_MAX_PAGES: 'lib/agent-audit/deep-contract.ts',
  DEFAULT_PAGE_TIMEOUT_MS: 'lib/agent-audit/deep-contract.ts',
  MIN_PAGE_BUDGET_MS: 'lib/agent-audit/deep-contract.ts',
  WORK_FAULT_TYPES: 'lib/fix-attempt-faults.ts',
};

const COPY_NAMES: ReadonlySet<string> = new Set([...Object.keys(DECLARED_IN), 'MAX_PAGES', 'PAGE_TIMEOUT_MS']);
const COPY_NUMBERS: ReadonlySet<number> = new Set([DEFAULT_PAGE_TIMEOUT_MS, MIN_PAGE_BUDGET_MS]);
const FAULT_TYPES: ReadonlySet<string> = new Set(WORK_FAULT_TYPES);

async function parse(file: string): Promise<ts.SourceFile> {
  return ts.createSourceFile(file, await fs.readFile(file, 'utf8'), ts.ScriptTarget.Latest, true);
}

function walk(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}

function relative(source: ts.SourceFile): string {
  return path.relative(srcDir, source.fileName).split(path.sep).join('/');
}

function where(source: ts.SourceFile, node: ts.Node): string {
  const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
  return `${relative(source)}:${line + 1}`;
}

async function sourceFiles(dir: string): Promise<string[]> {
  const names = await fs.readdir(dir, { recursive: true });
  return names.filter((n) => n.endsWith('.ts')).map((n) => path.join(dir, n));
}

test('the three deep-tier constants hold their values', () => {
  assert.deepEqual([DEFAULT_MAX_PAGES, DEFAULT_PAGE_TIMEOUT_MS, MIN_PAGE_BUDGET_MS], [3, 90_000, 20_000]);
});

test('each of the four values is declared once, in its pure module', async () => {
  const found: string[] = [];
  for (const file of await sourceFiles(srcDir)) {
    const source = await parse(file);
    walk(source, (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && COPY_NAMES.has(node.name.text)) {
        found.push(`${node.name.text} in ${relative(source)}`);
      }
    });
  }
  assert.deepEqual(found.sort(), Object.entries(DECLARED_IN).map(([name, file]) => `${name} in ${file}`).sort());
});

test('no file under src/workflows holds a literal copy of any of the four', async () => {
  const found: string[] = [];
  for (const file of await sourceFiles(path.join(srcDir, 'workflows'))) {
    const source = await parse(file);
    walk(source, (node) => {
      if (ts.isNumericLiteral(node) && COPY_NUMBERS.has(Number(node.text))) {
        found.push(`${where(source, node)} ${node.getText(source)}`);
      }
      if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && FAULT_TYPES.has(node.text)) {
        found.push(`${where(source, node)} '${node.text}'`);
      }
      if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'maxPages' && ts.isNumericLiteral(node.initializer)) {
        found.push(`${where(source, node)} ${node.getText(source)}`);
      }
    });
  }
  assert.deepEqual(found, [], 'import the value from its pure module');
});

test('fix-attempt-faults.ts imports nothing and reads no process, and Work retries none of its faults', async () => {
  const source = await parse(faultsPath);
  const problems: string[] = [];
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) problems.push(`${where(source, statement)} ${ts.SyntaxKind[statement.kind]}`);
  }
  walk(source, (node) => {
    if (ts.isIdentifier(node) && (node.text === 'process' || node.text === 'require')) {
      problems.push(`${where(source, node)} ${node.text}`);
    }
    if (ts.isCallExpression(node)) problems.push(`${where(source, node)} call`);
  });
  assert.deepEqual(problems, []);
  assert.deepEqual(FIX_WORK_OPTIONS.retry.nonRetryableErrorTypes, [...WORK_FAULT_TYPES]);
});
