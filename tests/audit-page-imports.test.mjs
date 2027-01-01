import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { flaggedImportsReachedFrom, importsBinding, moduleSource } from './helpers/import-graph.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

const RUN_PATH = [
  'src/lib/fast-audit.mjs',
  'src/lib/mcp-fast-standalone.mjs',
  'src/lib/mcp-rate-limit.mjs',
  'src/lib/audit-pointer.mjs',
  'src/lib/mcp-temporal.mjs',
  'src/lib/audit-stored.ts',
  '@mattpyle/steward/agent-audit/fast',
];

const DECISIONS = 'src/lib/audit-request.ts';

/** @param {string} entry */
function runPathReachedFromPage(entry, projectRoot = root) {
  return flaggedImportsReachedFrom(join(projectRoot, entry), projectRoot, {
    flagged: (target) => RUN_PATH.includes(target),
    stopAt: [DECISIONS],
  });
}

test('the /audit page reaches the runner, the limiter, the store and Temporal only through audit-request', () => {
  assert.deepEqual(runPathReachedFromPage('src/pages/audit.astro'), []);
});

test('the /audit markdown twin reaches none of the runner, the limiter, the request decisions or Temporal', () => {
  const reached = flaggedImportsReachedFrom(join(root, 'src/pages/audit.md.ts'), root, {
    flagged: (target) =>
      ['src/lib/fast-audit.mjs', 'src/lib/mcp-fast-standalone.mjs', 'src/lib/mcp-rate-limit.mjs', 'src/lib/mcp-temporal.mjs', DECISIONS].includes(target),
  });
  assert.deepEqual(reached, []);
});

test('the page walk follows component frontmatter and helpers, and stops at audit-request', () => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-page-imports-'));
  const write = (name, text) => {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  };
  write('src/pages/audit.astro', "---\nimport Body from '../components/Body.astro';\nimport { auditRequest } from '../lib/audit-request';\n---\n<Body />\n");
  write('src/components/Body.astro', "---\nimport { helper } from '../lib/helper.mjs';\n---\n<p />\n");
  write('src/lib/helper.mjs', "export { checkRateLimit } from './mcp-rate-limit.mjs';\nconst run = await import('./fast-audit.mjs');\n");
  write('src/lib/audit-request.ts', "import { createSiteFastAudit } from './fast-audit.mjs';\n");
  write('src/lib/mcp-rate-limit.mjs', 'export const checkRateLimit = 1;\n');
  write('src/lib/fast-audit.mjs', 'export const createSiteFastAudit = 1;\n');
  assert.deepEqual(runPathReachedFromPage('src/pages/audit.astro', dir), [
    'src/pages/audit.astro -> src/components/Body.astro -> src/lib/helper.mjs -> src/lib/mcp-rate-limit.mjs',
    'src/pages/audit.astro -> src/components/Body.astro -> src/lib/helper.mjs -> src/lib/fast-audit.mjs',
  ]);
});

const ID_BUILDER = 'fastAuditActivityIdFor';
const ID_OWNER = 'src/lib/mcp-fast-standalone.mjs';

/** @param {string} folder */
function siteModules(folder) {
  return readdirSync(join(root, folder), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(mjs|cjs|js|ts|mts|astro)$/.test(entry.name))
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).replaceAll('\\', '/'));
}

test('only the standalone runner names the activity id builder, so no other module can rebuild a run’s id', () => {
  const files = [...siteModules('src'), 'middleware.ts'];
  const naming = files.filter((file) => importsBinding(moduleSource(join(root, file)) ?? '', ID_BUILDER));
  assert.deepEqual(naming, [ID_OWNER]);
});

test('the id rule sees a named, renamed, re-exported, namespaced and destructured use of the builder', () => {
  const uses = [
    "import { fastAuditActivityIdFor } from 'x';",
    "import { fastAuditActivityIdFor as idFor } from 'x';",
    "export { fastAuditActivityIdFor } from 'x';",
    "import * as contract from 'x';\nconst id = contract.fastAuditActivityIdFor(origin, now);",
    "const { fastAuditActivityIdFor: idFor } = await import('x');",
    "const { fastAuditActivityIdFor } = await import('x');",
  ];
  for (const source of uses) assert.equal(importsBinding(source, ID_BUILDER), true, source);
  assert.equal(importsBinding("import { auditWorkflowIdFor } from 'x';", ID_BUILDER), false);
});
