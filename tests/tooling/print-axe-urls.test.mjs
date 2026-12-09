import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { RETRO_ROUTES } from '../../scripts/lib/retro-routes.mjs';
import { axeUrls } from '../../scripts/print-axe-urls.mjs';
import { findBash } from '../helpers/bash.mjs';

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


function axeStepBody() {
  const lines = workflow.split('\n');
  const start = lines.findIndex((line) => line.includes('name: Run axe-core accessibility audit') && !line.includes('('));
  const run = lines.findIndex((line, index) => index > start && line.trim() === 'run: |');
  const body = [];
  for (const line of lines.slice(run + 1)) {
    if (line.trim() !== '' && !line.startsWith('          ')) break;
    body.push(line.slice(10));
  }
  return body.join('\n');
}

function runAxeStep(nodeStub) {
  const dir = mkdtempSync(path.join(tmpdir(), 'axe-step-'));
  try {
    const log = path.join(dir, 'npm-args.txt');
    const stubs = { node: nodeStub, npm: 'printf \'%s\n\' "$@" > "$NPM_LOG"\n' };
    for (const [name, body] of Object.entries(stubs)) {
      writeFileSync(path.join(dir, name), `#!/usr/bin/env bash\n${body}`);
      chmodSync(path.join(dir, name), 0o755);
    }
    const result = spawnSync(findBash(), ['-e', '-c', axeStepBody()], {
      encoding: 'utf8',
      env: { ...process.env, NPM_LOG: log, PATH: `${dir}${path.delimiter}${process.env.PATH}` },
    });
    const npmArgs = existsSync(log) ? readFileSync(log, 'utf8').trimEnd().split('\n') : null;
    return { status: result.status, npmArgs };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the axe step fails, and runs no scan, when the script fails', () => {
  const { status, npmArgs } = runAxeStep('exit 3\n');
  assert.notEqual(status, 0);
  assert.equal(npmArgs, null);
});

test('the axe step fails, and runs no scan, when the script prints nothing', () => {
  const { status, npmArgs } = runAxeStep('exit 0\n');
  assert.notEqual(status, 0);
  assert.equal(npmArgs, null);
});

test('the axe step passes every printed URL to the scan as its own argument', () => {
  const urls = ['http://localhost:4321/', 'http://localhost:4321/audit?url=https://example.com'];
  const { status, npmArgs } = runAxeStep(`printf '%s\n' ${urls.map((url) => `'${url}'`).join(' ')}\n`);
  assert.equal(status, 0);
  assert.deepEqual(npmArgs.slice(-2), urls);
});
