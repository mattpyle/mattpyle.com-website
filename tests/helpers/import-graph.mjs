import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import ts from 'typescript';

const EXTENSIONS = ['', '.mjs', '.js', '.ts', '.mts', '.json', '/index.mjs', '/index.js', '/index.ts'];

const CODE = /\.(mjs|cjs|js|ts|mts)$/;

/**
 * @param {string} from
 * @param {string} specifier
 */
export function resolveRelative(from, specifier) {
  const base = resolve(dirname(from), specifier);
  for (const extension of EXTENSIONS) {
    const candidate = base + extension;
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/**
 * @param {string} file
 * @returns {string | null}
 */
export function moduleSource(file) {
  if (CODE.test(file)) return readFileSync(file, 'utf8');
  if (!file.endsWith('.astro')) return null;
  const match = readFileSync(file, 'utf8').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  return match ? match[1] : '';
}

/**
 * @param {string} file
 * @param {string} projectRoot
 */
function shown(file, projectRoot) {
  return relative(projectRoot, file).replaceAll('\\', '/');
}

/**
 * @param {string} entry
 * @param {string} projectRoot
 * @param {{ flagged: (target: string) => boolean, stopAt?: string[], onFile?: (file: string, source: string) => void }} rule
 * @returns {string[]}
 */
export function flaggedImportsReachedFrom(entry, projectRoot, { flagged, stopAt = [], onFile }) {
  const reached = [];
  const seen = new Set();
  const queue = [{ file: resolve(entry), via: [shown(resolve(entry), projectRoot)] }];
  while (queue.length > 0) {
    const { file, via } = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    const source = moduleSource(file);
    if (source === null) continue;
    onFile?.(via[via.length - 1], source);
    const { importedFiles } = ts.preProcessFile(source, true, true);
    for (const { fileName: specifier } of importedFiles) {
      const bare = !specifier.startsWith('.') && !specifier.startsWith('/');
      if (bare) {
        if (flagged(specifier.replace(/^node:/, ''))) reached.push(`${via.join(' -> ')} -> ${specifier}`);
        continue;
      }
      const target = resolveRelative(file, specifier);
      if (!target) continue;
      const name = shown(target, projectRoot);
      if (flagged(name)) reached.push(`${via.join(' -> ')} -> ${name}`);
      else if (!stopAt.includes(name)) queue.push({ file: target, via: [...via, name] });
    }
  }
  return reached;
}

/**
 * @param {string} source
 * @param {string} binding
 * @returns {boolean}
 */
export function importsBinding(source, binding) {
  const file = ts.createSourceFile('module.ts', source, ts.ScriptTarget.Latest, true);
  let found = false;
  /** @param {ts.Node} node */
  const visit = (node) => {
    if (found) return;
    if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) {
      if ((node.propertyName ?? node.name).text === binding) found = true;
    }
    if (ts.isBindingElement(node) && (node.propertyName ?? node.name).getText() === binding) found = true;
    if (ts.isIdentifier(node) && node.text === binding) {
      const access = node.parent;
      if (ts.isPropertyAccessExpression(access) && access.name === node) found = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/**
 * @param {string} entry
 * @param {string} projectRoot
 * @returns {Map<string, string>}
 */
export function modulesReachedFrom(entry, projectRoot) {
  const modules = new Map();
  flaggedImportsReachedFrom(entry, projectRoot, { flagged: () => false, onFile: (file, source) => modules.set(file, source) });
  return modules;
}

/**
 * @param {string} source
 * @returns {string[]}
 */
export function importAttributesIn(source) {
  const file = ts.createSourceFile('module.ts', source, ts.ScriptTarget.Latest, true);
  const found = [];
  /** @param {ts.Node} node */
  const visit = (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.attributes) found.push(node.getText());
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length > 1) {
      found.push(node.getText());
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}
