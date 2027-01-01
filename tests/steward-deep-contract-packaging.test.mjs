import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const stewardRoot = path.join(repoRoot, 'agents', 'steward');
const stewardPackage = JSON.parse(readFileSync(path.join(stewardRoot, 'package.json'), 'utf8'));

const ENTRY = './agent-audit/deep-contract';

function valueSpecifiersIn(file, source) {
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

test('the deep-contract entry is published', () => {
  assert.ok(stewardPackage.exports[ENTRY], `${ENTRY} is missing from the exports map`);
});

test('the deep-contract entry imports nothing at runtime', () => {
  const entry = path.join(stewardRoot, stewardPackage.exports[ENTRY].default);
  const specifiers = valueSpecifiersIn(entry, readFileSync(entry, 'utf8'));
  assert.deepEqual(
    specifiers,
    [],
    'the deep-contract entry must publish names and types only. A value import here is a module ' +
      "graph the site's function bundle inherits, and the argument for this second exports entry " +
      'is that it inherits none.',
  );
});

test('the entry carries the names the /mcp function starts a workflow with', async () => {
  const contract = await import('@mattpyle/steward/agent-audit/deep-contract');
  assert.equal(contract.AUDIT_WORKFLOW_TYPE, 'auditSiteWorkflow');
  assert.equal(contract.AUDIT_TASK_QUEUE, 'steward-audit');
  assert.equal(contract.AUDIT_STATE_QUERY, 'getAuditState');
  assert.equal(contract.BLOCKED_TARGET, 'BlockedTarget');
  assert.equal(typeof contract.DEEP_BUDGET_SECONDS, 'number');
  assert.equal(
    contract.auditWorkflowIdFor('https://example.com', 'deep', '1a2b3c4d'),
    'steward-audit-example.com-deep-1a2b3c4d',
  );
});

test('the entry carries the names the fast tool starts a standalone activity with', async () => {
  const contract = await import('@mattpyle/steward/agent-audit/deep-contract');
  assert.equal(contract.AUDIT_FAST_ACTIVITY_TYPE, 'auditSiteFast');
  assert.equal(contract.AUDIT_FAST_TASK_QUEUE, 'steward-audit-fast');
  assert.equal(
    contract.fastAuditActivityIdFor('https://example.com', new Date('2026-09-04T17:42:11.000Z')),
    'audit:https://example.com:2026-09-04T17',
  );
});

test('the fast activity ID buckets by the UTC hour, not by the local one', async () => {
  const contract = await import('@mattpyle/steward/agent-audit/deep-contract');
  const early = contract.fastAuditActivityIdFor('https://example.com', new Date('2026-09-04T17:00:00.000Z'));
  const late = contract.fastAuditActivityIdFor('https://example.com', new Date('2026-09-04T17:59:59.999Z'));
  const next = contract.fastAuditActivityIdFor('https://example.com', new Date('2026-09-04T18:00:00.000Z'));
  assert.equal(early, late, 'anything inside one UTC hour is one audit');
  assert.notEqual(late, next, 'the next hour is a new audit');
});
