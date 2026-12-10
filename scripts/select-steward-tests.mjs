#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const FULL_GLOB = 'tests/**/*.test.ts';
const REPLAY = 'tests/workflows/replay.test.ts';
const CHROME = 'tests/lib/agent-audit-deep-chrome.test.ts';
const STEWARD = 'agents/steward';

const FULL_EXACT = new Set([
  'package.json',
  'package-lock.json',
  `${STEWARD}/package.json`,
  '.github/workflows/ci.yml',
  'scripts/route-changes.sh',
  'scripts/select-steward-tests.mjs',
]);
const FULL_PREFIXES = [`${STEWARD}/tests/helpers/`, `${STEWARD}/tests/fixtures/`];

export const UNREAD_FOLDERS = [`${STEWARD}/reviews/_scorecard/`];

export const DIRECTORY_READERS = {
  'tests/lib/long-retry.test.ts': ['src/activities/'],
  'tests/lib/npm-cli-command.test.ts': ['src/', 'scripts/'],
  'tests/lib/steward-update.test.ts': ['src/workflows/'],
  'tests/lib/fix-park.test.ts': ['src/workflows/'],
  'tests/workflows/finding-fix-path.test.ts': ['src/'],
  'tests/lib/worker-role.test.ts': ['src/'],
  'tests/lib/hosted-worker-registry.test.ts': ['src/'],
  'tests/workflows/bounded-workers.test.ts': ['tests/'],
  'tests/workflows/patch-markers.test.ts': ['src/workflows/'],
  'tests/workflows/fixture-table.test.ts': ['tests/'],
  'tests/workflows/patch-branches.test.ts': ['tests/'],
};

export const FIXTURES_README = `${STEWARD}/tests/fixtures/histories/README.md`;
export const FIXTURES_README_READERS = ['tests/workflows/fixture-table.test.ts', 'tests/workflows/patch-branches.test.ts', 'tests/workflows/patch-markers.test.ts'];

export const SITE_FOLDERS = ['src/content/', 'src/data/'];
export const SITE_READERS = {
  'tests/activities/cspell-published.test.ts': ['src/content/'],
  'tests/activities/dictionary.test.ts': ['src/content/'],
  'tests/lib/agent-audit-checks.test.ts': ['src/data/'],
  'tests/lib/fix-log-rules.test.ts': ['src/content/'],
  'tests/lib/scorecard-aggregate.test.ts': ['src/data/'],
};

export const RULE_COPY_READERS = {
  'tests/lib/fix-log-rules.test.ts': ['src/content.config.ts', 'scripts/fix-log-entries.mjs', 'scripts/lib/fix-metadata.mjs'],
};

const posix = (p) => p.split(path.sep).join('/');

function loadTypeScript(root) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const paths = [root, path.join(root, STEWARD), here];
  const require = createRequire(import.meta.url);
  try {
    return require(require.resolve('typescript', { paths }));
  } catch {
    return null;
  }
}

function walk(dir, keep, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, keep, out);
    else if (keep(entry.name)) out.push(full);
  }
  return out;
}

function buildGraph(ts, stewardDir) {
  const configPath = path.join(stewardDir, 'tsconfig.json');
  const parsed = ts.parseJsonConfigFileContent(ts.readConfigFile(configPath, ts.sys.readFile).config, ts.sys, stewardDir);
  const options = { ...parsed.options, noEmit: true, noLib: true, types: [], skipLibCheck: true };
  const host = ts.createCompilerHost(options, false);
  host.resolveModuleNameLiterals = (literals, containingFile) =>
    literals.map((literal) =>
      literal.text.startsWith('.')
        ? ts.resolveModuleName(literal.text, containingFile, options, host)
        : { resolvedModule: undefined },
    );
  const program = ts.createProgram({ rootNames: parsed.fileNames, options, host });
  const inSteward = (file) => !path.relative(stewardDir, file).startsWith('..');
  const edges = new Map();
  const literalsOf = new Map();
  const specifiersOf = (sf, literals) => {
    const out = [];
    const visit = (node) => {
      if (literals && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))) literals.push(node.text);
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        const typeOnly = ts.isImportDeclaration(node) ? node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword : node.isTypeOnly;
        if (!typeOnly && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) out.push(node.moduleSpecifier.text);
      } else if (ts.isImportEqualsDeclaration(node)) {
        const ref = node.moduleReference;
        if (!node.isTypeOnly && ts.isExternalModuleReference(ref) && ts.isStringLiteralLike(ref.expression)) out.push(ref.expression.text);
      } else if (ts.isCallExpression(node) && node.arguments.length > 0 && ts.isStringLiteralLike(node.arguments[0])) {
        const callee = node.expression;
        if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require')) {
          out.push(node.arguments[0].text);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return out;
  };
  for (const sf of program.getSourceFiles()) {
    const file = path.resolve(sf.fileName);
    if (!inSteward(file) || sf.isDeclarationFile) continue;
    const literals = path.relative(stewardDir, file).split(path.sep)[0] === 'tests' ? [] : null;
    if (literals) literalsOf.set(file, literals);
    const targets = new Set();
    for (const specifier of specifiersOf(sf, literals)) {
      if (!specifier.startsWith('.')) continue;
      const resolved = ts.resolveModuleName(specifier, file, options, host).resolvedModule?.resolvedFileName;
      if (resolved && inSteward(path.resolve(resolved))) targets.add(path.resolve(resolved));
    }
    edges.set(file, targets);
  }
  return { edges, literalsOf };
}

function literalTargets(literals, file, stewardDir, byBasename) {
  const found = new Set();
  for (const literal of literals) {
    if (!/\.(?:m?ts|m?js)$/.test(literal) || /\s/.test(literal)) continue;
    if (literal.includes('/')) {
      for (const from of [path.dirname(file), stewardDir]) {
        const target = path.resolve(from, literal);
        if (fs.existsSync(target) && fs.statSync(target).isFile()) found.add(target);
      }
    } else {
      for (const target of byBasename.get(literal) ?? []) found.add(target);
    }
  }
  return [...found];
}

function ownerModules(stewardDir, inner) {
  for (let dir = path.posix.dirname(inner); dir.startsWith('src/'); dir = path.posix.dirname(dir)) {
    const full = path.join(stewardDir, dir);
    if (!fs.existsSync(full)) continue;
    const owners = fs.readdirSync(full).filter((n) => n.endsWith('.ts') && !n.endsWith('.d.ts'));
    if (owners.length > 0) return owners.map((n) => `${dir}/${n}`);
  }
  return null;
}

/**
 * @param {object} input
 * @param {string} input.root
 * @param {string[]} input.changed
 * @param {string} [input.event]
 * @param {boolean} [input.browser]
 * @param {object} input.ts
 * @returns {{ mode: 'all' | 'list' | 'none', files: string[], reasons: string[] }}
 */
export function selectTests(input) {
  const result = selectByGraph(input);
  if (!input.browser || result.mode === 'all') return result;
  const files = result.files.includes(CHROME) ? result.files : [...result.files, CHROME].sort();
  return { mode: 'list', files, reasons: [...result.reasons, `${CHROME} runs for a change that sets browser`] };
}

function selectByGraph(input) {
  if ((input.event ?? 'pull_request') !== 'pull_request') {
    return { mode: 'all', files: [], reasons: [`the event is ${input.event}, not a pull request`] };
  }
  const readmeChanged = input.changed.some((p) => posix(p.trim()) === FIXTURES_README);
  const graph = selectByImports({ ...input, changed: input.changed.filter((p) => posix(p.trim()) !== FIXTURES_README) });
  if (graph.mode === 'all') return graph;
  const files = new Set(graph.files);
  const reasons = [...(graph.mode === 'none' ? [] : graph.reasons), ...graph.notes];
  const paths = input.changed.map((p) => posix(p.trim())).filter(Boolean);
  if (readmeChanged) {
    for (const test of FIXTURES_README_READERS) {
      files.add(test);
      reasons.push(`${test} reads ${FIXTURES_README}`);
    }
  }
  for (const folder of SITE_FOLDERS) {
    const hit = paths.find((p) => p.startsWith(folder));
    if (!hit) continue;
    const readers = Object.keys(SITE_READERS).filter((test) => SITE_READERS[test].includes(folder));
    for (const test of readers) {
      files.add(test);
      reasons.push(`${test} reads ${folder} (changed: ${hit})`);
    }
    if (readers.length === 0) reasons.push(`no test reads ${folder} (changed: ${hit})`);
  }
  for (const [test, sources] of Object.entries(RULE_COPY_READERS)) {
    const hit = paths.find((p) => sources.includes(p));
    if (!hit) continue;
    files.add(test);
    reasons.push(`${test} compares Steward's copy with ${hit}`);
  }
  if (files.size === 0) return { mode: 'none', files: [], reasons: [...graph.reasons, ...reasons] };
  return { mode: 'list', files: [...files].sort(), reasons };
}

function selectByImports({ root, changed, ts }) {
  const all = (reason) => ({ mode: 'all', files: [], reasons: [reason] });

  const stewardDir = path.join(root, STEWARD);
  const paths = changed.map((p) => posix(p.trim())).filter(Boolean);
  const changedSteward = [];
  const notes = [];
  for (const p of paths) {
    const base = path.posix.basename(p);
    if (FULL_EXACT.has(p)) return all(`${p} is shared by every test`);
    if (/^tsconfig.*\.json$/.test(base)) return all(`${p} sets the compiler options`);
    const prefix = FULL_PREFIXES.find((x) => p.startsWith(x));
    if (prefix) return all(`${p} is under ${prefix}, which every test loads or reads`);
    const unread = UNREAD_FOLDERS.find((x) => p.startsWith(x));
    if (unread) {
      notes.push(`no test reads ${unread} from disk (changed: ${p})`);
      continue;
    }
    if (!p.startsWith(`${STEWARD}/`)) continue;
    const inner = p.slice(STEWARD.length + 1);
    if (inner.endsWith('.ts') && !inner.endsWith('.d.ts')) changedSteward.push(inner);
    else if (/\.md$/.test(inner) && !inner.startsWith('src/')) continue;
    else if (/^(Dockerfile|\.dockerignore|console\.cmd)$/.test(inner)) continue;
    else {
      const owners = ownerModules(stewardDir, inner);
      if (!owners) return all(`${p} is not TypeScript, so no import graph says who reads it`);
      changedSteward.push(inner, ...owners);
    }
  }
  if (changedSteward.length === 0) return { mode: 'none', files: [], reasons: ['no changed file is Steward TypeScript'], notes };

  const tests = walk(path.join(stewardDir, 'tests'), (n) => n.endsWith('.test.ts')).map((f) => posix(path.relative(stewardDir, f)));
  tests.sort();
  const { edges, literalsOf } = buildGraph(ts, stewardDir);
  const rel = (file) => posix(path.relative(stewardDir, file));

  const stewardFiles = walk(stewardDir, (n) => /\.(m?ts|m?js)$/.test(n) && !n.endsWith('.d.ts'));
  const byBasename = new Map();
  for (const f of stewardFiles) {
    if (!byBasename.has(path.basename(f))) byBasename.set(path.basename(f), []);
    byBasename.get(path.basename(f)).push(f);
  }
  for (const [file, literals] of literalsOf) {
    for (const target of literalTargets(literals, file, stewardDir, byBasename)) edges.get(file).add(target);
  }
  for (const [test, dirs] of Object.entries(DIRECTORY_READERS)) {
    const file = path.join(stewardDir, test);
    for (const dir of dirs) {
      for (const f of stewardFiles) if (rel(f).startsWith(dir) && edges.has(file)) edges.get(file).add(f);
    }
  }

  const changedSet = new Set(changedSteward);
  const selected = [];
  const reasons = [];
  for (const test of tests) {
    const start = path.join(stewardDir, test);
    const seen = new Set([start]);
    const stack = [start];
    let hit;
    while (stack.length) {
      const file = stack.pop();
      if (!hit && changedSet.has(rel(file))) hit = rel(file);
      for (const next of edges.get(file) ?? []) {
        if (!seen.has(next)) {
          seen.add(next);
          stack.push(next);
        }
      }
    }
    if (hit) {
      selected.push(test);
      reasons.push(`${test} reaches ${hit}`);
    }
  }
  if ([...changedSet].some((f) => f.startsWith('src/workflows/')) && !selected.includes(REPLAY)) {
    selected.push(REPLAY);
    reasons.push(`${REPLAY} rides with a change under src/workflows/`);
  }
  selected.sort();
  return selected.length === 0
    ? { mode: 'none', files: [], reasons: ['no test imports a changed file'], notes }
    : { mode: 'list', files: selected, reasons, notes };
}

async function main() {
  let root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const args = process.argv.slice(2);
  let event = 'pull_request';
  let browser = false;
  const changed = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--event') event = args[++i];
    else if (args[i] === '--root') root = path.resolve(args[++i]);
    else if (args[i] === '--browser') browser = true;
    else changed.push(args[i]);
  }
  if (changed.length === 0 && !process.stdin.isTTY) changed.push(...fs.readFileSync(0, 'utf8').split(/\r?\n/));
  const ts = loadTypeScript(root);
  if (!ts) throw new Error('the typescript package is not installed here; run npm ci');
  const result = selectTests({ root, changed, event, ts, browser });
  for (const reason of result.reasons) console.error(`select-steward-tests: ${reason}`);
  console.log(result.mode === 'all' ? FULL_GLOB : result.files.join(' '));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`select-steward-tests: ${error.stack ?? error}`);
    process.exit(1);
  });
}
