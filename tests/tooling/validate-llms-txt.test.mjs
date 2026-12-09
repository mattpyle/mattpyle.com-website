import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { SITE_ORIGIN } from '../../src/data/site-origin.mjs';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const SCRIPT = 'scripts/validate-llms-txt.mjs';

const PAGE = `<html><head><link rel="describedby" href="${SITE_ORIGIN}/llms.txt"><link rel="alternate" type="text/markdown" href="${SITE_ORIGIN}/index.md"></head></html>`;

/** @param {string[]} routes */
function run(routes) {
  const dir = mkdtempSync(join(tmpdir(), 'validate-llms-txt-'));
  const write = (path, text) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  try {
    write('package.json', '{"type":"module"}');
    write(
      'node_modules/@mattpyle/steward/package.json',
      '{"name":"@mattpyle/steward","type":"module","exports":{"./agent-audit/fast":"./fast.mjs"}}',
    );
    write(
      'node_modules/@mattpyle/steward/fast.mjs',
      'export const checkLlmsTxtConformance = () => ({ ok: true, violations: [], parsed: { title: "T", sections: [], links: [] } });',
    );
    write('scripts/lib/built-routes.mjs', 'export const builtRoutes = () => JSON.parse(process.env.ROUTES);');
    mkdirSync(join(dir, 'src/data'), { recursive: true });
    copyFileSync(join(repo, 'src/data/site-origin.mjs'), join(dir, 'src/data/site-origin.mjs'));
    copyFileSync(join(repo, SCRIPT), join(dir, SCRIPT));
    write(
      'network.mjs',
      `globalThis.fetch = async (url) => String(url).endsWith('/llms.txt')
  ? new Response('# T', { headers: { 'content-type': 'text/plain' } })
  : new Response(process.env.PAGE);`,
    );
    return spawnSync(process.execPath, ['--import', pathToFileURL(join(dir, 'network.mjs')).href, join(dir, SCRIPT)], {
      encoding: 'utf8',
      env: { ...process.env, PAGE, ROUTES: JSON.stringify(routes) },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a build that advertises llms.txt on its routes passes', () => {
  const result = run(['/']);
  assert.equal(result.status, 0, result.stderr);
});

test('a build with no routes fails and says so', () => {
  const result = run([]);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /no built route to check/);
});
