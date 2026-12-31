import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkCheckout, hooksWarning, installProblems } from '../../scripts/check-install.mjs';

const SCRIPT = fileURLToPath(new URL('../../scripts/check-install.mjs', import.meta.url));

const LOCK = {
  packages: {
    '': { version: '0.0.1' },
    'agents/steward': { version: '0.0.1' },
    'node_modules/@mattpyle/steward': { link: true },
    'node_modules/astro': { version: '7.4.12' },
    'node_modules/@scope/dev': { version: '2.0.0', dev: true },
    'agents/steward/node_modules/zod': { version: '4.6.7' },
    'node_modules/@rollup/rollup-linux-x64-gnu': { version: '4.0.0', optional: true },
  },
};

const MATCHING = {
  packages: {
    'node_modules/@mattpyle/steward': { link: true },
    'node_modules/astro': { version: '7.4.12' },
    'node_modules/@scope/dev': { version: '2.0.0' },
    'agents/steward/node_modules/zod': { version: '4.6.7' },
  },
};

const installedWith = (path, entry) => {
  const packages = { ...MATCHING.packages, [path]: entry };
  if (!entry) delete packages[path];
  return { packages };
};

function checkout(t, { license = 'MIT\n', installed = MATCHING } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'check-install-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = {
    LICENSE: license,
    'package-lock.json': JSON.stringify(LOCK),
    ...(installed ? { 'node_modules/.package-lock.json': JSON.stringify(installed) } : {}),
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

test('a matching install passes', (t) => {
  assert.deepEqual(installProblems(LOCK, MATCHING), { total: 3, problems: [] });
  const result = checkCheckout(checkout(t));
  assert.equal(result.ok, true, result.message);
  assert.match(result.message, /3 packages match/);
});

test('a missing package fails, nested workspace installs included', () => {
  assert.deepEqual(installProblems(LOCK, installedWith('node_modules/@scope/dev')).problems, ['@scope/dev@2.0.0 is not installed']);
  assert.deepEqual(installProblems(LOCK, installedWith('agents/steward/node_modules/zod')).problems, ['zod@4.6.7 is not installed']);
});

test('on Vercel an absent package passes, and one at the wrong version still fails', (t) => {
  const absent = checkout(t, { installed: installedWith('node_modules/@scope/dev') });
  assert.equal(checkCheckout(absent, {}).ok, false);
  assert.equal(checkCheckout(absent, { VERCEL: '1' }).ok, true);
  const stale = checkout(t, { installed: installedWith('node_modules/astro', { version: '7.0.0' }) });
  assert.match(checkCheckout(stale, { VERCEL: '1' }).message, /astro is 7\.0\.0/);
});

test('a wrong version fails', () => {
  assert.deepEqual(installProblems(LOCK, installedWith('node_modules/astro', { version: '7.0.0' })).problems, [
    'astro is 7.0.0, the lockfile says 7.4.12',
  ]);
});

test('an absent optional package passes, and a present one at another version fails', () => {
  assert.deepEqual(installProblems(LOCK, MATCHING).problems, []);
  const stale = installedWith('node_modules/@rollup/rollup-linux-x64-gnu', { version: '3.0.0' });
  assert.equal(installProblems(LOCK, stale).problems.length, 1);
});

test('the message names the first packages and the command that fixes them', (t) => {
  const result = checkCheckout(checkout(t, { installed: installedWith('node_modules/astro') }));
  assert.equal(result.ok, false);
  assert.match(result.message, /1 package\./);
  assert.match(result.message, /astro@7\.4\.12 is not installed/);
  assert.match(result.message, /npm ci/);
});

test('a checkout with no install of its own fails', (t) => {
  const result = checkCheckout(checkout(t, { installed: null }));
  assert.equal(result.ok, false);
  assert.match(result.message, /no install of its own/);
  assert.match(result.message, /npm ci/);
});

test('a checkout with Windows line endings fails and names the conversion command', (t) => {
  const result = checkCheckout(checkout(t, { license: 'MIT\r\nLicence\r\n' }));
  assert.equal(result.ok, false);
  assert.match(result.message, /Windows line endings/);
  assert.match(result.message, /node scripts\/convert-checkout-to-lf\.mjs/);
  assert.doesNotMatch(result.message, /npm ci/);
});

test('both faults are reported in one run', (t) => {
  const { message } = checkCheckout(checkout(t, { license: 'MIT\r\n', installed: installedWith('node_modules/astro') }));
  assert.match(message, /convert-checkout-to-lf/);
  assert.match(message, /npm ci/);
});

test('the script exits 1 on a stale checkout and 0 on a good one', (t) => {
  for (const [installed, status] of [
    [MATCHING, 0],
    [installedWith('node_modules/astro'), 1],
  ]) {
    const root = checkout(t, { installed });
    mkdirSync(join(root, 'scripts'));
    copyFileSync(SCRIPT, join(root, 'scripts/check-install.mjs'));
    const run = spawnSync(process.execPath, [join(root, 'scripts/check-install.mjs')], { encoding: 'utf8' });
    assert.equal(run.status, status, run.stderr);
  }
});

test('the hook warning shows when core.hooksPath is not the .githooks of this checkout or the main one, and never under CI', (t) => {
  const root = checkout(t);
  mkdirSync(join(root, 'scripts'));
  copyFileSync(SCRIPT, join(root, 'scripts/check-install.mjs'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'CI' && !name.startsWith('GIT_')));
  Object.assign(env, { GIT_CONFIG_GLOBAL: join(root, 'no-global-config'), GIT_CONFIG_NOSYSTEM: '1' });
  const git = (...args) => assert.equal(spawnSync('git', args, { cwd: root, env }).status, 0);
  const run = (extra) => {
    const result = spawnSync(process.execPath, [join(root, 'scripts/check-install.mjs')], { env: { ...env, ...extra }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stderr.trim();
  };
  const warning = 'check-install warning: the pre-push lint hook is off. Fix: `git config core.hooksPath .githooks`';

  git('init', '--quiet');
  assert.equal(run(), warning);
  assert.equal(run({ CI: 'true' }), '');
  git('config', 'core.hooksPath', 'elsewhere');
  assert.equal(run(), warning);
  git('config', 'core.hooksPath', '.githooks');
  assert.equal(run(), '');
  git('config', 'core.hooksPath', join(root, '.githooks'));
  assert.equal(run(), '');

  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--quiet', '--allow-empty', '--no-verify', '-m', 'start');
  const worktree = join(root, 'worktree');
  git('worktree', 'add', '--quiet', worktree);
  assert.equal(hooksWarning(worktree, env), null);
  git('config', 'core.hooksPath', join(root, 'elsewhere'));
  assert.equal(hooksWarning(worktree, env), warning);
});
