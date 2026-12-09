import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = new URL('../../', import.meta.url);

/** @param {string} path */
export function frontmatterOf(path) {
  const source = readFileSync(fileURLToPath(new URL(path, ROOT)), 'utf8');
  const fence = source.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fence) throw new Error(`${path}: no frontmatter fence`);
  return ts.createSourceFile(path, fence[1], ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

/** @param {ts.Node} node */
function stringValue(node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return stringValue(node.left) + stringValue(node.right);
  }
  throw new Error(`not a plain string: ${node.getText()}`);
}

/**
 * @param {ts.SourceFile} file
 * @param {string} name
 * @returns {string}
 */
export function constString(file, name) {
  let found;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText() === name && node.initializer) {
      found = stringValue(node.initializer);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  if (found === undefined) throw new Error(`no const ${name}`);
  return found;
}

/**
 * @param {ts.SourceFile} file
 * @param {string} name
 * @returns {string[][]}
 */
export function arrayProperties(file, name) {
  const found = [];
  const visit = (node) => {
    if (
      ts.isPropertyAssignment(node) &&
      node.name.getText() === name &&
      ts.isArrayLiteralExpression(node.initializer)
    ) {
      found.push(node.initializer.elements.map(stringValue));
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}
