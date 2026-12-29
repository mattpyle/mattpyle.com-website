import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HOOK = fileURLToPath(new URL('../../.githooks/post-checkout', import.meta.url));
const root = mkdtempSync(path.join(tmpdir(), 'post-checkout-'));
after(() => rmSync(root, { recursive: true, force: true }));

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
};

/**
 * @param {string} name
 * @param {{ ignore: string, instructions?: string }} options
 */
function repository(name, { ignore, instructions }) {
  const main = path.join(root, name);
  const hooks = path.join(root, `${name}-hooks`);
  for (const folder of [main, hooks]) mkdirSync(folder);
  copyFileSync(HOOK, path.join(hooks, 'post-checkout'));
  chmodSync(path.join(hooks, 'post-checkout'), 0o755);
  /** @param {string[]} args */
  const git = (...args) => execFileSync('git', args, { cwd: main, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '--quiet', '-b', 'master');
  writeFileSync(path.join(main, '.gitignore'), ignore);
  git('add', '.gitignore');
  git('commit', '--quiet', '-m', 'base');
  git('config', 'core.hooksPath', hooks);
  if (instructions) writeFileSync(path.join(main, 'AGENTS.md'), instructions);
  const worktree = path.join(root, `${name}-worktree`);
  return { git, worktree, copy: path.join(worktree, 'AGENTS.md') };
}

test('a new worktree has the main checkout\'s agent instructions', () => {
  const { git, worktree, copy } = repository('ignored', { ignore: '/AGENTS.md\n', instructions: 'the rules\n' });
  git('worktree', 'add', '--quiet', '--detach', worktree);
  assert.equal(readFileSync(copy, 'utf8'), 'the rules\n');
});

test('a later checkout keeps instructions that the worktree has changed', () => {
  const { git, worktree, copy } = repository('changed', { ignore: '/AGENTS.md\n', instructions: 'the rules\n' });
  git('worktree', 'add', '--quiet', '--detach', worktree);
  writeFileSync(copy, 'changed here\n');
  git('-C', worktree, 'checkout', '--quiet', '-b', 'topic');
  assert.equal(readFileSync(copy, 'utf8'), 'changed here\n');
});

test('a branch that does not ignore the instructions never receives them', () => {
  const { git, worktree, copy } = repository('tracked', { ignore: 'node_modules/\n', instructions: 'the rules\n' });
  git('worktree', 'add', '--quiet', '--detach', worktree);
  assert.equal(existsSync(copy), false);
});

test('a checkout works when the main checkout has no instructions', () => {
  const { git, worktree, copy } = repository('absent', { ignore: '/AGENTS.md\n' });
  git('worktree', 'add', '--quiet', '--detach', worktree);
  assert.equal(existsSync(copy), false);
});
