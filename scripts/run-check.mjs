#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const PARTS = ['check:types', 'lint'];

const root = fileURLToPath(new URL('..', import.meta.url));

/**
 * @param {string} name
 * @param {string} npm
 * @returns {Promise<{ name: string, status: number, output: string }>}
 */
function runNpmScript(name, npm) {
  return new Promise((resolve, reject) => {
    const env = process.stdout.isTTY ? { ...process.env, FORCE_COLOR: '1' } : process.env;
    const child = spawn(process.execPath, [npm, 'run', '--silent', name], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (chunk) => (output += chunk));
    child.on('error', reject);
    child.on('close', (code) => resolve({ name, status: code ?? 1, output }));
  });
}

/** @param {{ name: string, status: number, output: string }[]} results */
export function report(results) {
  const failuresLast = [...results].sort((a, b) => Number(a.status !== 0) - Number(b.status !== 0));
  return {
    text: failuresLast.map(({ name, status, output }) => `${output.trimEnd()}\n${name}: ${status === 0 ? 'passed' : `failed, exit ${status}`}\n`).join('\n'),
    status: results.find(({ status }) => status !== 0)?.status ?? 0,
  };
}

async function main() {
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error('Run this through npm: `npm run check`.');
  const { text, status } = report(await Promise.all(PARTS.map((name) => runNpmScript(name, npm))));
  process.stdout.write(text);
  process.exitCode = status;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
