import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

let bash;

export function findBash() {
  bash ??= locateBash();
  return bash;
}

function locateBash() {
  const candidates = process.platform === 'win32' ? gitBash() : ['/usr/bin/bash', '/bin/bash'];
  const found = candidates.find((path) => existsSync(path));
  if (!found) throw notFound(candidates.join(', '));
  return found;
}

function gitBash() {
  let execPath;
  try {
    execPath = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
  } catch (err) {
    throw notFound(`the Git folder, but \`git --exec-path\` failed (${err.message})`);
  }
  return [resolve(execPath, '..', '..', '..', 'bin', 'bash.exe')];
}

const notFound = (where) => new Error(`bash was not found. Looked in: ${where}`);
