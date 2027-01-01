import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const SCRIPT = fileURLToPath(new URL('../../scripts/validate-html.mjs', import.meta.url));

const OUTPUT_ROOTS_STUB = `
import { fileURLToPath } from 'node:url';
export const DIST = fileURLToPath(new URL('.', import.meta.url));
`;

const BUILT_ROUTES_STUB = `
export const builtRoutes = () => ['/', '/about/'];
`;

const NETWORK_STUB = `
const { answers, pauses } = { answers: JSON.parse(process.env.ANSWERS), pauses: [] };
globalThis.setTimeout = (done, ms) => (pauses.push(ms), queueMicrotask(done));
globalThis.fetch = async (url) => {
  if (!String(url).startsWith('https://validator.w3.org/')) return new Response('<!doctype html>');
  const { status = 200, messages = [] } = answers.shift() ?? {};
  return new Response(JSON.stringify({ messages }), { status });
};
process.on('exit', () => console.log('pauses ' + JSON.stringify(pauses)));
`;

/** @param {{ status?: number, messages?: { type: string, message: string }[] }[]} answers */
function run(answers) {
  const dir = mkdtempSync(join(tmpdir(), 'validate-html-'));
  try {
    mkdirSync(join(dir, 'scripts/lib'), { recursive: true });
    copyFileSync(SCRIPT, join(dir, 'scripts/validate-html.mjs'));
    writeFileSync(join(dir, 'scripts/lib/built-routes.mjs'), BUILT_ROUTES_STUB);
    writeFileSync(join(dir, 'scripts/lib/output-roots.mjs'), OUTPUT_ROOTS_STUB);
    writeFileSync(join(dir, 'network.mjs'), NETWORK_STUB);
    return spawnSync(
      process.execPath,
      ['--import', pathToFileURL(join(dir, 'network.mjs')).href, join(dir, 'scripts/validate-html.mjs'), '--transport', 'w3c'],
      { encoding: 'utf8', env: { ...process.env, ANSWERS: JSON.stringify(answers) } },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** @param {string} message */
const error = (message) => ({ type: 'error', message });

test('the three listed exceptions do not fail the run', () => {
  const result = run([
    {
      messages: [
        error('Bad value “origin-trial” for attribute “http-equiv” on element “meta”.'),
        error('The resource violates Content Security Policy (meta tag).'),
        error('Attribute “toolname” not allowed on element “form” at this point.'),
        error('Attribute “tooldescription” not allowed on element “form” at this point.'),
        error('Attribute “toolparamdescription” not allowed on element “input” at this point.'),
      ],
    },
  ]);
  assert.equal(result.status, 0, result.stderr);
});

test('each exception is a narrow match: its neighbours still fail the run', () => {
  for (const message of [
    'Bad value “refreshed” for attribute “http-equiv” on element “meta”.',
    'Bad value “x” for attribute “content”: Content Security Policy is malformed.',
    'Attribute “toolautosubmit” not allowed on element “form” at this point.',
  ]) {
    const result = run([{ messages: [error(message)] }]);
    assert.equal(result.status, 1, message);
    assert.match(result.stderr, /1 error\(s\)/);
  }
});

test('the public service is paced, and a 429 is retried with a growing wait', () => {
  const result = run([{ status: 429 }, { status: 429 }]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /pauses \[5000,10000,1000,1000\]/);
});

const GOOD_PAGE =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>A page</title></head><body><p>Text</p></body></html>';
const BAD_PAGE = '<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body><p>Text</p></div></body></html>';
const hasJava = spawnSync('java', ['-version'], { stdio: 'ignore' }).status === 0;

const JAR_STUB = `
import { createRequire } from 'node:module';
import { syncBuiltinESMExports } from 'node:module';
globalThis.fetch = async () => new Response(process.env.PAGE);
if (process.env.NU_STDERR !== undefined) {
  const childProcess = createRequire(import.meta.url)('node:child_process');
  const real = childProcess.spawnSync;
  childProcess.spawnSync = (command, args, options) =>
    command === 'java' && args[0] === '-jar' ? { status: 0, stdout: '', stderr: process.env.NU_STDERR } : real(command, args, options);
  syncBuiltinESMExports();
}
`;

/**
 * @param {{ page?: string, nuStderr?: string }} options
 */
function runJar({ page = GOOD_PAGE, nuStderr } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'validate-html-jar-'));
  try {
    mkdirSync(join(dir, 'scripts/lib'), { recursive: true });
    mkdirSync(join(dir, 'node_modules/vnu-jar'), { recursive: true });
    copyFileSync(SCRIPT, join(dir, 'scripts/validate-html.mjs'));
    writeFileSync(join(dir, 'scripts/lib/built-routes.mjs'), BUILT_ROUTES_STUB);
    writeFileSync(join(dir, 'scripts/lib/output-roots.mjs'), OUTPUT_ROOTS_STUB);
    writeFileSync(join(dir, 'network.mjs'), JAR_STUB);
    const jar = nuStderr === undefined ? String(createRequire(import.meta.url)('vnu-jar')) : join(dir, 'vnu.jar');
    writeFileSync(join(dir, 'node_modules/vnu-jar/index.js'), 'module.exports = process.env.VNU_JAR;');
    const env = { ...process.env, PAGE: page, VNU_JAR: jar };
    if (nuStderr !== undefined) env.NU_STDERR = nuStderr;
    return spawnSync(
      process.execPath,
      ['--import', pathToFileURL(join(dir, 'network.mjs')).href, join(dir, 'scripts/validate-html.mjs'), '--transport', 'jar'],
      { encoding: 'utf8', env },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('an empty Nu report fails, so nothing is checked silently', () => {
  const result = runJar({ nuStderr: '' });
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /Nu printed no report on stderr or stdout/);
});

test('a Nu report with no messages list fails', () => {
  const result = runJar({ nuStderr: '{}' });
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /holds no "messages" list/);
});

test('a Nu report that lists no message passes', () => {
  const result = runJar({ nuStderr: '{"messages":[]}' });
  assert.equal(result.status, 0, result.stderr);
});

test('Nu on a real Java run: a valid page passes and a broken page fails', { skip: hasJava || process.env.CI ? false : 'Java is not installed' }, () => {
  assert.equal(runJar().status, 0);
  const broken = runJar({ page: BAD_PAGE });
  assert.equal(broken.status, 1, broken.stdout);
  assert.match(broken.stderr, /error\(s\)/);
});
