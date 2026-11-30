import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * The full path of `bash`, found without the PATH: PowerShell's has none, and
 * on Windows a PATH search can reach the WSL launcher in System32.
 *
 * Call it inside a test, so that a machine with no `bash` fails that test.
 */
export function findBash() {
  const candidates = process.platform === 'win32' ? gitBash() : ['/usr/bin/bash', '/bin/bash'];
  const found = candidates.find((path) => existsSync(path));
  if (!found) throw notFound(candidates.join(', '));
  return found;
}

// `usr\bin\bash.exe` from PowerShell lacks `grep`, `wc` and `mktemp`, so the helper takes `bin\bash.exe`.
function gitBash() {
  let execPath;
  try {
    execPath = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
  } catch (err) {
    throw notFound(`the Git folder, but \`git --exec-path\` failed (${err.message})`);
  }
  // `--exec-path` is <Git>/mingw64/libexec/git-core.
  return [resolve(execPath, '..', '..', '..', 'bin', 'bash.exe')];
}

const notFound = (where) => new Error(`bash was not found. Looked in: ${where}`);
