import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import stylelint from 'stylelint';
import { findBash } from '../helpers/bash.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const HOOKS = path.join(ROOT, '.githooks');
const NO_INSTALL = 'pre-push: this worktree has no install.';
const SKIPPED = 'pre-push: no linted file in this push, lint skipped';
const BLOCKED = 'pre-push: push blocked.';
const KEY = 'hooks.privatePattern';
const LINT_INPUTS = ['package.json', 'package-lock.json', 'eslint-suppressions.json', 'stylelint-suppressions.json'];

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
  GIT_TERMINAL_PROMPT: '0',
};

function gitIn(cwd) {
  return (...args) => execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function write(dir, file, text = `${file}\n`) {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), text);
}

const root = mkdtempSync(path.join(tmpdir(), 'pre-push-'));
after(() => rmSync(root, { recursive: true, force: true }));

const template = path.join(root, 'template');
let copies = 0;

const placesIn = (dir) => ({ remote: path.join(dir, 'remote.git'), seedDir: path.join(dir, 'seed'), workDir: path.join(dir, 'work') });

function buildTemplate() {
  const { remote, seedDir, workDir } = placesIn(template);
  const noSampleHooks = path.join(root, 'no-sample-hooks');
  const hooks = path.join(template, 'hooks');
  for (const folder of [noSampleHooks, path.join(template, 'no-hooks'), hooks]) mkdirSync(folder, { recursive: true });
  for (const name of ['pre-push', 'lint-scope.sh']) copyFileSync(path.join(HOOKS, name), path.join(hooks, name));
  chmodSync(path.join(hooks, 'pre-push'), 0o755);
  execFileSync('git', ['init', '--quiet', '--bare', `--template=${noSampleHooks}`, '-b', 'master', remote], { env: ENV });

  const clone = (dir, hooksPath) => {
    execFileSync('git', ['clone', '--quiet', `--template=${noSampleHooks}`, remote, dir], { env: ENV, stdio: 'ignore' });
    const git = gitIn(dir);
    git('remote', 'set-url', 'origin', '../remote.git');
    git('config', 'core.hooksPath', hooksPath);
    return git;
  };
  const seed = clone(seedDir, '../no-hooks');
  seed('checkout', '--quiet', '-b', 'master');
  write(seedDir, 'README.md');
  write(seedDir, 'src/lib/existing.ts');
  seed('add', '-A');
  seed('commit', '--quiet', '-m', 'base');
  seed('push', '--quiet', 'origin', 'master');
  clone(workDir, '../hooks');
}

function setup() {
  if (!existsSync(template)) buildTemplate();
  copies += 1;
  const dir = path.join(root, `copy-${copies}`);
  cpSync(template, dir, { recursive: true });
  const { remote, seedDir, workDir } = placesIn(dir);

  const commit = (git, cwd, files, message) => {
    for (const file of files) write(cwd, file, `${message} ${file}\n`);
    git('add', '-A');
    git('commit', '--quiet', '-m', message);
  };
  const push = (...args) => {
    const result = spawnSync('git', ['push', '--quiet', ...args], { cwd: workDir, env: ENV, encoding: 'utf8' });
    return { status: result.status, stderr: result.stderr };
  };
  return { remote, seed: gitIn(seedDir), seedDir, work: gitIn(workDir), workDir, push, commit };
}

const CONTENT = ['src/content/writing/a-post.md', 'src/assets/a-post/picture.png', 'public/a-file.txt', 'cspell.shared.yaml'];

test('a content-only push on a new branch passes with no install, and says the lint was skipped', () => {
  const { work, workDir, push, commit } = setup();
  work('checkout', '--quiet', '-b', 'steward/publish-a-post');
  commit(work, workDir, CONTENT, 'publish');
  const result = push('--force-with-lease', '-u', 'origin', 'steward/publish-a-post');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stderr.includes(SKIPPED), result.stderr);
});

test('a push that changes a linted file runs the lint, and stops with no install', () => {
  for (const file of ['src/lib/a.ts', 'src/components/A.astro', 'src/styles/a.css', 'scripts/a.mjs', 'tests/a.test.mjs', 'lint/a.mjs', 'eslint.config.mjs', 'package-lock.json']) {
    const { work, workDir, push, commit } = setup();
    work('checkout', '--quiet', '-b', 'linted');
    commit(work, workDir, [file], 'linted');
    const result = push('origin', 'linted');
    assert.equal(result.status, 1, file);
    assert.ok(result.stderr.includes(NO_INSTALL), `${file}: ${result.stderr}`);
  }
});

test('a push that only deletes a linted file runs the lint', () => {
  const { work, push } = setup();
  work('checkout', '--quiet', '-b', 'remove');
  work('rm', '--quiet', 'src/lib/existing.ts');
  work('commit', '--quiet', '-m', 'remove');
  const result = push('origin', 'remove');
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes(NO_INSTALL), result.stderr);
});

test('an update that adds content to a branch whose linted change is already on the remote passes', () => {
  const { seed, seedDir, work, workDir, push, commit } = setup();
  seed('checkout', '--quiet', '-b', 'feature');
  commit(seed, seedDir, ['src/lib/a.ts'], 'code');
  seed('push', '--quiet', 'origin', 'feature');
  work('fetch', '--quiet', 'origin');
  work('checkout', '--quiet', '-b', 'feature', 'origin/feature');
  commit(work, workDir, ['src/content/writing/a-post.md'], 'post');
  const result = push('origin', 'feature');
  assert.equal(result.status, 0, result.stderr);
});

test('a retry passes when this clone never fetched the remote branch, bounded by the other tracking refs', () => {
  const { seed, seedDir, work, workDir, push, commit } = setup();
  seed('checkout', '--quiet', '-b', 'steward/publish-a-post');
  commit(seed, seedDir, ['src/content/writing/old.md'], 'first try');
  seed('push', '--quiet', 'origin', 'steward/publish-a-post');
  work('checkout', '--quiet', '-b', 'steward/publish-a-post');
  commit(work, workDir, CONTENT, 'retry');
  const result = push('--force', 'origin', 'steward/publish-a-post');
  assert.equal(result.status, 0, result.stderr);
});

test('a force push passes with content only, and lints when it brings a linted file', () => {
  const { work, workDir, push, commit } = setup();
  work('checkout', '--quiet', '-b', 'rewrite');
  commit(work, workDir, ['src/content/writing/one.md'], 'one');
  assert.equal(push('origin', 'rewrite').status, 0);
  work('reset', '--quiet', '--hard', 'origin/master');
  commit(work, workDir, ['src/content/writing/two.md'], 'two');
  assert.equal(push('--force', 'origin', 'rewrite').status, 0);
  work('reset', '--quiet', '--hard', 'origin/master');
  commit(work, workDir, ['src/lib/b.ts'], 'code');
  const result = push('--force', 'origin', 'rewrite');
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes(NO_INSTALL), result.stderr);
});

test('a push of two refs lints when either one changes a linted file', () => {
  const { work, workDir, push, commit } = setup();
  work('checkout', '--quiet', '-b', 'content');
  commit(work, workDir, ['src/content/writing/a-post.md'], 'post');
  work('checkout', '--quiet', '-b', 'code', 'origin/master');
  commit(work, workDir, ['src/lib/a.ts'], 'code');
  const result = push('origin', 'content', 'code');
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes(NO_INSTALL), result.stderr);
});

test('a tag passes on a content-only commit and lints on a linted commit the remote has not seen', () => {
  const { work, workDir, push, commit } = setup();
  commit(work, workDir, ['src/content/writing/a-post.md'], 'post');
  work('tag', 'content-tag');
  assert.equal(push('origin', 'content-tag').status, 0);
  commit(work, workDir, ['src/lib/a.ts'], 'code');
  work('tag', '-a', '-m', 'annotated', 'code-tag');
  const result = push('origin', 'code-tag');
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes(NO_INSTALL), result.stderr);
});

test('a push that only deletes a branch passes', () => {
  const { seed, work, push } = setup();
  seed('push', '--quiet', 'origin', 'master:old');
  work('fetch', '--quiet', 'origin');
  const result = push('origin', '--delete', 'old');
  assert.equal(result.status, 0, result.stderr);
});

test('a push to a URL with no remote-tracking refs lints, because the hook cannot tell', () => {
  const { remote, work, workDir, push, commit } = setup();
  work('checkout', '--quiet', '-b', 'by-url');
  commit(work, workDir, ['src/content/writing/a-post.md'], 'post');
  const result = push(remote, 'by-url');
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes('no remote-tracking refs'), result.stderr);
  assert.ok(result.stderr.includes(NO_INSTALL), result.stderr);
});

test('a push is blocked when a file it changes holds a match, in text or binary, and passes with the key unset', () => {
  const { work, workDir, push, commit } = setup();
  work('checkout', '--quiet', '-b', 'private');
  write(workDir, 'src/content/writing/a-post.md', 'Zorkbox\n');
  write(workDir, 'public/a-file.bin', '\0\x01zorkbox\0');
  commit(work, workDir, [], 'post');
  work('config', KEY, 'nothing-holds-this');
  work('config', '--add', KEY, 'zork(box|pot)');
  const blocked = push('origin', 'private');
  assert.equal(blocked.status, 1, blocked.stderr);
  for (const shown of [BLOCKED, KEY, 'public/a-file.bin', 'src/content/writing/a-post.md']) assert.ok(blocked.stderr.includes(shown), blocked.stderr);
  assert.doesNotMatch(blocked.stderr, /zork/i);
  work('config', '--unset-all', KEY);
  const passed = push('origin', 'private');
  assert.equal(passed.status, 0, passed.stderr);
});

test('a match added in one commit of a push and removed in the next is blocked', () => {
  const { work, workDir, push, commit } = setup();
  work('checkout', '--quiet', '-b', 'private');
  write(workDir, 'src/content/writing/a-post.md', 'zorkbox\n');
  commit(work, workDir, [], 'added');
  commit(work, workDir, ['src/content/writing/a-post.md'], 'removed');
  work('config', KEY, 'zorkbox');
  const result = push('origin', 'private');
  assert.equal(result.status, 1, result.stderr);
  assert.ok(result.stderr.includes(BLOCKED), result.stderr);
});

test('a push passes when a match sits only in a file it does not change, after a merge of master too', () => {
  const { seed, seedDir, work, workDir, push, commit } = setup();
  work('checkout', '--quiet', '-b', 'older');
  commit(work, workDir, ['src/content/writing/a-post.md'], 'post');
  write(seedDir, 'public/a-file.txt', 'zorkbox\n');
  commit(seed, seedDir, [], 'elsewhere');
  seed('push', '--quiet', 'origin', 'master');
  work('fetch', '--quiet', 'origin');
  work('merge', '--quiet', '--no-edit', 'origin/master');
  work('config', KEY, 'zorkbox');
  const result = push('origin', 'older');
  assert.equal(result.status, 0, result.stderr);
});

test('when the hook cannot tell what a push changes, it searches the whole tree of the pushed commit', () => {
  const { remote, seed, seedDir, work, workDir, push, commit } = setup();
  write(seedDir, 'public/a-file.txt', 'zorkbox\n');
  commit(seed, seedDir, [], 'elsewhere');
  seed('push', '--quiet', 'origin', 'master');
  work('pull', '--quiet', 'origin', 'master');
  work('checkout', '--quiet', '-b', 'by-url');
  commit(work, workDir, ['src/content/writing/a-post.md'], 'post');
  work('config', KEY, 'zorkbox');
  const result = push(remote, 'by-url');
  assert.equal(result.status, 1, result.stderr);
  assert.ok(result.stderr.includes('public/a-file.txt'), result.stderr);
});

test('a pattern that git cannot compile blocks the push, and the output does not hold it', () => {
  const { work, workDir, push, commit } = setup();
  work('checkout', '--quiet', '-b', 'private');
  commit(work, workDir, ['src/content/writing/a-post.md'], 'post');
  work('config', KEY, 'zorkbox(');
  const result = push('origin', 'private');
  assert.equal(result.status, 1, result.stderr);
  assert.ok(result.stderr.includes('push blocked'), result.stderr);
  assert.doesNotMatch(result.stderr, /zork/i);
});

test('the hook lints exactly the files ESLint and Stylelint lint, and the inputs that change their verdict', async () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(
    pkg.scripts.lint,
    'eslint src scripts lint tests "*.{astro,ts,mts,cts,tsx,mjs,js,cjs,jsx}" && stylelint "src/**/*.{css,astro}" && node lint/check-stylelint-suppressions.mjs'
  );
  const relative = (file) => path.relative(ROOT, file).split(path.sep).join('/');
  const eslint = new ESLint({ cwd: ROOT, ruleFilter: () => false, warnIgnored: false });
  const eslinted = (await eslint.lintFiles(['src', 'scripts', 'lint', 'tests', '*.{astro,ts,mts,cts,tsx,mjs,js,cjs,jsx}'])).map((result) => relative(result.filePath));
  const { results } = await stylelint.lint({ files: 'src/**/*.{css,astro}', cwd: ROOT });
  const stylelinted = results.filter((result) => !result.ignored).map((result) => relative(result.source));

  const tracked = gitIn(ROOT)('ls-files');
  for (const input of LINT_INPUTS) assert.ok(tracked.split('\n').includes(input), input);
  const hookLints = execFileSync(findBash(), ['-c', '. .githooks/lint-scope.sh; while IFS= read -r f; do if lints_path "$f"; then printf "%s\\n" "$f"; fi; done'], {
    cwd: ROOT,
    input: `${tracked}\n`,
    encoding: 'utf8',
  })
    .split('\n')
    .filter(Boolean);

  const trackedFiles = new Set(tracked.split('\n'));
  const lintCovers = new Set([...eslinted, ...stylelinted, ...LINT_INPUTS].filter((file) => trackedFiles.has(file)));
  const hookCovers = new Set(hookLints);
  assert.deepEqual([...hookCovers].filter((file) => !lintCovers.has(file)), [], 'the hook lints for a file the lint does not cover');
  assert.deepEqual([...lintCovers].filter((file) => !hookCovers.has(file)), [], 'the lint covers a file the hook lets through');
});
