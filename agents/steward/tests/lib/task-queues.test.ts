import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import * as config from '../../src/config.js';
import * as taskQueues from '../../src/lib/task-queues.js';

const srcDir = fileURLToPath(new URL('../../src/', import.meta.url));
const workflowsDir = path.join(srcDir, 'workflows');
const modulePath = path.join(srcDir, 'lib', 'task-queues.ts');
const deepContractPath = path.join(srcDir, 'lib', 'agent-audit', 'deep-contract.ts');
const ALLOWED_REEXPORT = './agent-audit/deep-contract.js';

const queueNames: ReadonlySet<string> = new Set<string>(Object.values(taskQueues));

async function parse(file: string): Promise<ts.SourceFile> {
  return ts.createSourceFile(file, await fs.readFile(file, 'utf8'), ts.ScriptTarget.Latest, true);
}

function walk(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}

function where(source: ts.SourceFile, node: ts.Node): string {
  const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
  return `${path.relative(srcDir, source.fileName)}:${line + 1}`;
}

async function workflowFiles(): Promise<string[]> {
  const names = await fs.readdir(workflowsDir);
  return names.filter((n) => n.endsWith('.ts')).map((n) => path.join(workflowsDir, n));
}

test('the module names all eight queues, and config.ts exports the same values', () => {
  assert.deepEqual(
    [...queueNames].sort(),
    [
      'steward-audit',
      'steward-audit-fast',
      'steward-findings',
      'steward-findings-checks',
      'steward-findings-watch',
      'steward-fix',
      'steward-heavy',
      'steward-light',
    ],
  );
  for (const [name, value] of Object.entries(taskQueues)) {
    assert.equal((config as Record<string, unknown>)[name], value, `config.ts exports ${name} with the module's value`);
  }
});

test('no file under src/workflows holds a queue name as a string literal', async () => {
  const found: string[] = [];
  for (const file of await workflowFiles()) {
    const source = await parse(file);
    walk(source, (node) => {
      if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && queueNames.has(node.text)) {
        found.push(`${where(source, node)} '${node.text}'`);
      }
    });
  }
  assert.deepEqual(found, [], 'import the name from src/lib/task-queues.ts');
});

const QUEUE_SOURCES = new Map([
  ['../lib/task-queues.js', null],
  ['../lib/agent-audit/deep-contract.js', 'audit-site.ts'],
]);

test('workflow files import queue names from task-queues.ts, and only audit-site.ts takes its one from deep-contract.ts', async () => {
  const found: string[] = [];
  for (const file of await workflowFiles()) {
    const source = await parse(file);
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
      const bindings = statement.importClause?.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings)) continue;
      const from = statement.moduleSpecifier.text;
      for (const element of bindings.elements) {
        const imported = (element.propertyName ?? element.name).text;
        if (element.isTypeOnly || !(imported.startsWith('QUEUE_') || imported.endsWith('_TASK_QUEUE'))) continue;
        const only = QUEUE_SOURCES.get(from);
        if (only === undefined || (only !== null && only !== path.basename(file))) {
          found.push(`${where(source, element)} ${imported} from ${from}`);
        }
      }
      if (path.basename(file) === 'audit-site.ts' && from.endsWith('/task-queues.js')) {
        found.push(`${where(source, statement)} the public bundle would take in every queue name`);
      }
    }
  }
  assert.deepEqual(found, []);
});

test('no file under src/workflows re-exports a queue name', async () => {
  const found: string[] = [];
  for (const file of await workflowFiles()) {
    const source = await parse(file);
    for (const statement of source.statements) {
      if (!ts.isExportDeclaration(statement)) continue;
      const specifier = statement.moduleSpecifier;
      if (specifier && ts.isStringLiteral(specifier) && specifier.text.endsWith('/task-queues.js')) {
        found.push(where(source, statement));
      }
      if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) {
          if (element.name.text.startsWith('QUEUE_')) found.push(`${where(source, element)} ${element.name.text}`);
        }
      }
    }
  }
  assert.deepEqual(found, []);
});

test('the module imports nothing, reads no process, and re-exports only the audit names', async () => {
  const source = await parse(modulePath);
  const problems: string[] = [];
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) || ts.isImportEqualsDeclaration(statement)) {
      problems.push(`${where(source, statement)} import`);
    } else if (ts.isExportDeclaration(statement)) {
      const specifier = statement.moduleSpecifier;
      if (!specifier || !ts.isStringLiteral(specifier) || specifier.text !== ALLOWED_REEXPORT) {
        problems.push(`${where(source, statement)} export from ${specifier?.getText(source) ?? 'nothing'}`);
      }
    } else if (!ts.isVariableStatement(statement)) {
      problems.push(`${where(source, statement)} ${ts.SyntaxKind[statement.kind]}`);
    }
  }
  walk(source, (node) => {
    if (ts.isIdentifier(node) && (node.text === 'process' || node.text === 'require')) {
      problems.push(`${where(source, node)} ${node.text}`);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      problems.push(`${where(source, node)} dynamic import`);
    }
  });
  const reexports = source.statements.filter(ts.isExportDeclaration);
  assert.equal(reexports.length, 1, 'one re-export, of the audit names');
  assert.deepEqual(problems, []);
});

test('deep-contract.ts, which the module re-exports from, imports types only', async () => {
  const source = await parse(deepContractPath);
  const valueImports: string[] = [];
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) && !statement.importClause?.isTypeOnly) {
      const named = statement.importClause?.namedBindings;
      const allTypes =
        statement.importClause !== undefined &&
        statement.importClause.name === undefined &&
        named !== undefined &&
        ts.isNamedImports(named) &&
        named.elements.every((e) => e.isTypeOnly);
      if (!allTypes) valueImports.push(where(source, statement));
    }
    if (ts.isExportDeclaration(statement) && statement.moduleSpecifier && !statement.isTypeOnly) {
      valueImports.push(where(source, statement));
    }
  }
  assert.deepEqual(valueImports, []);
});
