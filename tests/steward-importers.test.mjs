import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

const ON_DEMAND_IMPORTERS = [
  'src/pages/a2a.ts',
  'src/pages/audit.astro',
  'src/pages/audit.md.ts',
  'src/pages/mcp.ts',
];

const RESOLUTIONS = ['', '.ts', '.mjs', '.js', '.astro', '/index.ts', '/index.mjs', '/index.js'];
const CODE = /\.(?:ts|mjs|js|astro)$/;
const SCRIPT = /<script\b(?:[^>"'{}]|"[^"]*"|'[^']*'|\{[^}]*\})*?(?:\/>|>([\s\S]*?)<\/script[^>]*>)/gi;

const NEW_IMPORTER =
  'A new importer of the Steward workspace needs its own argument in the pull request; then add it to ON_DEMAND_IMPORTERS.';

const relative = (file) => path.relative(repoRoot, file).split(path.sep).join('/');

function parsedModules(file, source = readFileSync(file, 'utf8')) {
  const frontmatter = file.endsWith('.astro') ? source.match(/^---\r?\n([\s\S]*?)\r?\n---/) : null;
  const parts = file.endsWith('.astro')
    ? [
        frontmatter?.[1] ?? '',
        ...[...source.slice(frontmatter?.[0].length ?? 0).matchAll(SCRIPT)].map((match) => match[1] ?? ''),
      ]
    : [source];
  return parts.map((part) => ts.createSourceFile(file, part, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS));
}

function valueSpecifiers(file, source) {
  const found = [];
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && node.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword) found.push(node.moduleSpecifier.text);
    else if (ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly)
      found.push(node.moduleSpecifier.text);
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [argument] = node.arguments;
      if (argument && ts.isStringLiteralLike(argument)) found.push(argument.text);
    }
    ts.forEachChild(node, visit);
  };
  parsedModules(file, source).forEach(visit);
  return found;
}

function resolveRelative(from, specifier) {
  const base = path.resolve(path.dirname(from), specifier.replace(/\?.*$/, ''));
  const hit = RESOLUTIONS.map((suffix) => base + suffix).find((candidate) =>
    statSync(candidate, { throwIfNoEntry: false })?.isFile(),
  );
  assert.ok(hit, `${relative(from)}: cannot resolve ${specifier}`);
  return hit;
}

function chainToSteward(file, seen = new Set()) {
  if (seen.has(file)) return null;
  seen.add(file);
  for (const specifier of valueSpecifiers(file)) {
    if (specifier.startsWith('@mattpyle/steward') || specifier.includes('agents/steward')) {
      return [relative(file), specifier];
    }
    if (!specifier.startsWith('.')) continue;
    const target = resolveRelative(file, specifier);
    const rest = CODE.test(target) ? chainToSteward(target, seen) : null;
    if (rest) return [relative(file), ...rest];
  }
  return null;
}

function isOnDemand(file) {
  return parsedModules(file)[0].statements.some(
    (statement) =>
      ts.isVariableStatement(statement) &&
      statement.declarationList.declarations.some(
        (declaration) =>
          declaration.name.getText() === 'prerender' &&
          declaration.initializer?.kind === ts.SyntaxKind.FalseKeyword,
      ),
  );
}

const reaching = readdirSync(path.join(repoRoot, 'src', 'pages'), { recursive: true })
  .map((name) => path.join(repoRoot, 'src', 'pages', name))
  .filter((file) => CODE.test(file))
  .map((file) => ({ file, chain: chainToSteward(file) }))
  .filter(({ chain }) => chain);

test('no prerendered page reaches the Steward workspace', () => {
  const prerendered = reaching.filter(({ file }) => !isOnDemand(file)).map(({ chain }) => chain.join(' -> '));
  assert.deepEqual(prerendered, [], `A prerendered page must not reach the Steward workspace. ${NEW_IMPORTER}`);
});

test('the pages that reach the Steward workspace are the ones named here', () => {
  const found = reaching.map(({ file }) => relative(file)).sort();
  assert.deepEqual(found, ON_DEMAND_IMPORTERS, `${NEW_IMPORTER}\n${reaching.map(({ chain }) => chain.join(' -> ')).join('\n')}`);
});

test('an import in an upper-case script block after a self-closing script tag is found', () => {
  const source = [
    '---',
    '---',
    '<script is:inline set:html={a > b} />',
    '<SCRIPT>',
    "  import '@mattpyle/steward/agent-audit/fast';",
    '</SCRIPT >',
  ].join('\n');
  assert.deepEqual(valueSpecifiers('page.astro', source), ['@mattpyle/steward/agent-audit/fast']);
});

test('the walk follows an import through a second module', () => {
  const file = path.join(repoRoot, 'src', 'lib', 'a2a-consultant-temporal.mjs');
  assert.deepEqual(chainToSteward(file)?.slice(0, 2), [
    'src/lib/a2a-consultant-temporal.mjs',
    'src/lib/mcp-temporal.mjs',
  ]);
});
