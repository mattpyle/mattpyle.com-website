import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export const INSTALL_FIX = 'npm ci';
export const LINE_ENDING_FIX = 'node scripts/convert-checkout-to-lf.mjs';
export const HOOKS_PATH = '.githooks';
export const HOOKS_FIX = `git config core.hooksPath ${HOOKS_PATH}`;

export const LINE_ENDING_CANARY = 'LICENSE';

const SHOWN = 5;

/**
 * @param {{ packages: Record<string, { version?: string, link?: boolean, optional?: boolean }> }} lock
 * @param {{ packages: Record<string, { version?: string }> }} installed
 * @param {{ partial?: boolean }} [options]
 * @returns {{ total: number, problems: string[] }}
 */
export function installProblems(lock, installed, { partial = false } = {}) {
  const problems = [];
  let total = 0;
  for (const [path, wanted] of Object.entries(lock.packages)) {
    if (!path.includes('node_modules/') || wanted.link) continue;
    const got = installed.packages[path];
    if (!got && (wanted.optional || partial)) continue;
    total += 1;
    const name = path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length);
    if (!got) problems.push(`${name}@${wanted.version} is not installed`);
    else if (got.version !== wanted.version) problems.push(`${name} is ${got.version}, the lockfile says ${wanted.version}`);
  }
  return { total, problems };
}

/** @param {string} path */
function readIfPresent(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * @param {string} root
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | null}
 */
export function hooksWarning(root, env = process.env) {
  if (env.CI) return null;
  const ask = ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--git-path', 'hooks'];
  const run = spawnSync('git', ask, { cwd: root, env, encoding: 'utf8' });
  const [checkout, commonDir, hooks] = (run.stdout ?? '').trim().split(/\r?\n/);
  if (hooks && [checkout, dirname(commonDir)].some((folder) => relative(join(folder, HOOKS_PATH), hooks) === '')) return null;
  return `check-install warning: the pre-push lint hook is off. Fix: \`${HOOKS_FIX}\``;
}

/**
 * @param {string} root
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ ok: boolean, message: string }}
 */
export function checkCheckout(root, env = process.env) {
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
    failures.push(
      'This checkout has no install of its own (node_modules/.package-lock.json is missing).',
      `Fix: run \`${INSTALL_FIX}\` at the repository root.`
    );
  } else {
    const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
    const result = installProblems(lock, JSON.parse(installed), { partial: Boolean(env.VERCEL) });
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
