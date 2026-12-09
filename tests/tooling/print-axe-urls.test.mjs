import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { RETRO_ROUTES } from '../../scripts/lib/retro-routes.mjs';
import { axeUrls } from '../../scripts/print-axe-urls.mjs';

const script = fileURLToPath(new URL('../../scripts/print-axe-urls.mjs', import.meta.url));
const workflow = readFileSync(fileURLToPath(new URL('../../.github/workflows/a11y.yml', import.meta.url)), 'utf8');

test('the script prints one localhost URL per retro route, in order', () => {
  const printed = execFileSync(process.execPath, [script], { encoding: 'utf8' }).trimEnd().split('\n');
  assert.deepEqual(printed, RETRO_ROUTES.map((route) => `http://localhost:4321${route}`));
});

test('quoted and query-string routes pass through unchanged', () => {
  assert.deepEqual(axeUrls(['/', '/audit?url=https://example.com', '/a/']), [
    'http://localhost:4321/',
    'http://localhost:4321/audit?url=https://example.com',
    'http://localhost:4321/a/',
  ]);
});

test('the workflow takes its URLs from the script and holds none of its own', () => {
  assert.match(workflow, /node scripts\/print-axe-urls\.mjs/);
  assert.doesNotMatch(workflow, /http:\/\/localhost:4321\//);
});
