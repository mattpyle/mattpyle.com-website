// The door check: runs first in `pretest`, `prebuild`, `predev` and `precheck`, and stops when the
// checkout is not the one the repository describes. Two things drift without anything reporting them:
//
//   1. The install. `node_modules` stays behind when `package-lock.json` moves and nobody runs
//      `npm ci`. npm records what it installed in `node_modules/.package-lock.json`; this compares
//      the two files, by version, which is far faster than `npm ls`.
//   2. Line endings. `.gitattributes` makes text LF, but git does not rewrite the files an existing
//      checkout already holds, and tests that read source as text then fail on `\r\n`.
//
// Left out of the install comparison:
//   - workspace links, which carry no version;
//   - an optional package that is absent, which is how another system's binary looks (a present one
//     at another version does fail);
//   - extra installed packages;
//   - the folders themselves: a package deleted by hand stays in npm's record and goes unseen;
//   - the Node version.
//
// It imports `node:` builtins only, because it runs before anything is known to be installed.
//
//   node scripts/check-install.mjs

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const INSTALL_FIX = 'npm ci';
export const LINE_ENDING_FIX = 'node scripts/convert-checkout-to-lf.mjs';
export const HOOKS_PATH = '.githooks';
export const HOOKS_FIX = `git config core.hooksPath ${HOOKS_PATH}`;

// One tracked text file stands for the checkout. LICENSE, because no change rewrites it: a file
// that a later commit touches arrives as LF in an old checkout and would hide the rest.
export const LINE_ENDING_CANARY = 'LICENSE';

const SHOWN = 5;

/**
 * Packages the lockfile names that the install lacks or holds at another version.
 * @param {{ packages: Record<string, { version?: string, link?: boolean, optional?: boolean }> }} lock `package-lock.json`
 * @param {{ packages: Record<string, { version?: string }> }} installed `node_modules/.package-lock.json`
 * @returns {{ total: number, problems: string[] }}
 */
export function installProblems(lock, installed) {
  const problems = [];
  let total = 0;
  for (const [path, wanted] of Object.entries(lock.packages)) {
    // The root and the workspaces' own folders have no `node_modules/` in their key.
    if (!path.includes('node_modules/') || wanted.link) continue;
    const got = installed.packages[path];
    if (!got && wanted.optional) continue;
    total += 1;
    const name = path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length);
    if (!got) problems.push(`${name}@${wanted.version} is not installed`);
    else if (got.version !== wanted.version) problems.push(`${name} is ${got.version}, the lockfile says ${wanted.version}`);
  }
  return { total, problems };
}

/** The file's text, or null when there is no such file. @param {string} path */
function readIfPresent(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * The warning for a checkout whose git does not run the tracked hooks, or null.
 * @param {string} root
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | null}
 */
export function hooksWarning(root, env = process.env) {
  if (env.CI) return null;
  const run = spawnSync('git', ['config', '--get', 'core.hooksPath'], { cwd: root, env, encoding: 'utf8' });
  if (run.stdout?.trim() === HOOKS_PATH) return null;
  return `check-install warning: the pre-push lint hook is off. Fix: \`${HOOKS_FIX}\``;
}

/**
 * Both checks on the checkout at `root`.
 * @param {string} root
 * @returns {{ ok: boolean, message: string }}
 */
export function checkCheckout(root) {
  const failures = [];
  let total = 0;

  if (readIfPresent(join(root, LINE_ENDING_CANARY))?.includes('\r\n')) {
    failures.push(
      `This checkout still has Windows line endings (${LINE_ENDING_CANARY} holds CRLF).`,
      `Fix: run \`${LINE_ENDING_FIX}\` at the repository root.`
    );
  }

  const installed = readIfPresent(join(root, 'node_modules/.package-lock.json'));
  if (installed === null) {
    // Node resolves upwards, so a worktree inside another checkout would otherwise run on that
    // checkout's install and say nothing.
    failures.push(
      'This checkout has no install of its own (node_modules/.package-lock.json is missing).',
      `Fix: run \`${INSTALL_FIX}\` at the repository root.`
    );
  } else {
    const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
    const result = installProblems(lock, JSON.parse(installed));
    total = result.total;
    const count = result.problems.length;
    if (count > 0) {
      failures.push(
        `The install does not match package-lock.json: ${count} package${count === 1 ? '' : 's'}.`,
        ...result.problems.slice(0, SHOWN).map((problem) => `  ${problem}`),
        ...(count > SHOWN ? [`  and ${count - SHOWN} more`] : []),
        `Fix: run \`${INSTALL_FIX}\` at the repository root.`
      );
    }
  }

  return failures.length > 0
    ? { ok: false, message: ['check-install failed.', ...failures].join('\n') }
    : { ok: true, message: `check-install: ${total} packages match package-lock.json, line endings are LF.` };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const { ok, message } = checkCheckout(root);
  (ok ? console.log : console.error)(message);
  const warning = hooksWarning(root);
  if (warning) console.warn(warning);
  if (!ok) process.exitCode = 1;
}
