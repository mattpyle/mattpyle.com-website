import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const SCRIPT = fileURLToPath(new URL('../../scripts/validate-html.mjs', import.meta.url));

const BUILT_ROUTES_STUB = `
import { fileURLToPath } from 'node:url';
export const DIST = fileURLToPath(new URL('.', import.meta.url));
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
