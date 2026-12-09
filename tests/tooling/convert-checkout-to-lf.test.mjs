import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { convert } from '../../scripts/convert-checkout-to-lf.mjs';

const PINNED = '* text=auto eol=lf\n*.cmd text eol=crlf\n';

/**
 * A checkout as an old Windows clone is after pulling the pin: committed as LF, checked out as CRLF,
 * with `.gitattributes` now saying LF. The same on every system, because `core.autocrlf` is set in
 * the repository itself.
 */
function oldCheckout(t, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'to-lf-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const write = (path, text) => writeFileSync(join(root, path), text);
  const read = (path) => readFileSync(join(root, path), 'latin1');
  const commit = (message) => {
    git('add', '-A');
    git('-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message);
  };

  git('init', '-q', '-b', 'master');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  git('config', 'core.autocrlf', 'false');
  const names = ['clean.txt', 'staged.txt', 'unstaged.txt', 'both.txt'];
  for (const name of names) write(name, 'one\ntwo\n');
  write('run.cmd', '@echo off\n');
  write('image.bin', Buffer.from([0x89, 0x00, 0x0d, 0x0a, 0x01]));
  for (const [path, text] of Object.entries(extra)) write(path, text);
  commit('base');

  // Check the files out again with CRLF, then pin LF, as the pull does.
  git('config', 'core.autocrlf', 'true');
  for (const name of [...names, 'run.cmd']) rmSync(join(root, name));
  git('checkout', '--', '.');
  write('.gitattributes', PINNED);
  git('add', '.gitattributes');
  git('-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'pin');

  return { root, git, write, read, commit };
}

test('staged, unstaged and untracked work all survive, and git sees the same state', (t) => {
  const { root, git, write, read } = oldCheckout(t);
  assert.equal(read('clean.txt'), 'one\r\ntwo\r\n', 'the fixture starts as CRLF');

  write('staged.txt', 'one\r\ntwo\r\nstaged\r\n');
  write('added.txt', 'new\n');
  git('add', 'staged.txt', 'added.txt');
  write('unstaged.txt', 'one\r\ntwo\r\nunstaged\r\n');
  write('both.txt', 'one\r\ntwo\r\nfirst\r\n');
  git('add', 'both.txt');
  write('both.txt', 'one\r\ntwo\r\nfirst\r\nsecond\r\n');
  write('untracked.txt', 'mine\r\n');

  const state = () => ({
    status: git('status', '--porcelain'),
    staged: git('diff', '--cached'),
    unstaged: git('diff'),
  });
  const before = state();

  const result = convert(root);

  assert.deepEqual(result.skipped, []);
  assert.deepEqual([...result.converted].sort(), ['both.txt', 'clean.txt', 'staged.txt', 'unstaged.txt']);
  assert.deepEqual(state(), before);
  assert.equal(read('clean.txt'), 'one\ntwo\n');
  assert.equal(read('staged.txt'), 'one\ntwo\nstaged\n');
  assert.equal(read('unstaged.txt'), 'one\ntwo\nunstaged\n');
  assert.equal(read('both.txt'), 'one\ntwo\nfirst\nsecond\n');
  assert.equal(read('untracked.txt'), 'mine\r\n', 'an untracked file is not opened');
  assert.equal(read('run.cmd'), '@echo off\r\n', 'a file pinned to CRLF keeps it');
  assert.equal(read('image.bin'), Buffer.from([0x89, 0x00, 0x0d, 0x0a, 0x01]).toString('latin1'));
});

test('a deleted file stays deleted, and a second run converts nothing', (t) => {
  const { root, git } = oldCheckout(t);
  rmSync(join(root, 'unstaged.txt'));
  const before = git('status', '--porcelain');
  convert(root);
  assert.equal(git('status', '--porcelain'), before);
  assert.deepEqual(convert(root).converted, []);
});

test('a file committed with CRLF is left alone and named', (t) => {
  const { root, read, git } = oldCheckout(t, { 'committed-crlf.txt': 'a\r\nb\r\n' });
  const result = convert(root);
  assert.deepEqual(result.skipped, [{ path: 'committed-crlf.txt', reason: 'committed with CRLF' }]);
  assert.equal(read('committed-crlf.txt'), 'a\r\nb\r\n');
  assert.equal(git('diff', '--name-only'), '');
});

test('a file git was told not to watch is left alone and named', (t) => {
  const { root, read, git } = oldCheckout(t);
  git('update-index', '--assume-unchanged', 'clean.txt');
  const result = convert(root);
  assert.deepEqual(result.skipped, [{ path: 'clean.txt', reason: 'marked assume-unchanged or skip-worktree' }]);
  assert.equal(read('clean.txt'), 'one\r\ntwo\r\n');
});

test('an unresolved merge refuses the whole run', (t) => {
  const { root, git, write, read, commit } = oldCheckout(t);
  git('checkout', '-q', '-b', 'other');
  write('both.txt', 'theirs\n');
  commit('theirs');
  git('checkout', '-q', 'master');
  write('both.txt', 'ours\n');
  commit('ours');
  assert.throws(() => git('merge', 'other'));

  const result = convert(root);
  assert.match(result.refused, /unresolved merge/);
  assert.equal(read('clean.txt'), 'one\r\ntwo\r\n');
});

test('a checkout that pins nothing to LF is refused', (t) => {
  const { root, git, read } = oldCheckout(t);
  git('reset', '-q', '--hard', 'HEAD~1');
  const result = convert(root);
  assert.match(result.refused, /pins no file to LF/);
  assert.equal(read('clean.txt'), 'one\r\ntwo\r\n');
});
