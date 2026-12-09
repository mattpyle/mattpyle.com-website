import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../..', import.meta.url));

const SCRIPTS = [
  'scripts/build-if-stale.mjs',
  'scripts/record-build-inputs.mjs',
  'scripts/write-build-stamp.mjs',
  'scripts/lib/build-inputs.mjs',
  'scripts/lib/render-entry.mjs',
];

const FAKE_NPM = `
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';

const node = (script) => spawnSync(process.execPath, [script], { stdio: 'inherit' });

node('scripts/record-build-inputs.mjs');
if (process.env.EDIT_DURING_BUILD) appendFileSync('src/page.astro', 'edited during the build\\n');
mkdirSync('.vercel/output/functions/_render.func', { recursive: true });
writeFileSync('.vercel/output/functions/_render.func/.vc-config.json', '{"handler":"entry.mjs"}');
writeFileSync('.vercel/output/functions/_render.func/entry.mjs', '');
node('scripts/write-build-stamp.mjs');
appendFileSync('node_modules/builds.log', 'built\\n');
`;

function checkout(t) {
  const root = mkdtempSync(join(tmpdir(), 'build-if-stale-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, content) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  };
  for (const script of SCRIPTS) {
    mkdirSync(dirname(join(root, script)), { recursive: true });
    copyFileSync(join(REPO, script), join(root, script));
  }
  write('.gitignore', 'dist/\n.vercel/\nnode_modules/\n');
  write('node_modules/npm.mjs', FAKE_NPM);
  write('src/page.astro', 'page\n');
  write('tests/page.spec.ts', 'spec\n');
  write('README.md', 'readme\n');
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
  git('init');
  git('add', '.');

  const builds = () => {
    const log = join(root, 'node_modules/builds.log');
    return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').length : 0;
  };
  const run = (extra = {}) => {
    const before = builds();
    const env = { ...process.env, SHOW_DRAFTS: '', VERCEL_ENV: '', VERCEL_URL: '', ...extra };
    env.npm_execpath = join(root, 'node_modules/npm.mjs');
    const result = spawnSync(process.execPath, ['scripts/build-if-stale.mjs'], { cwd: root, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return builds() > before;
  };
  return { root, write, run };
}

test('builds when there is no build, then not again while nothing changes', (t) => {
  const { run } = checkout(t);
  assert.equal(run(), true);
  assert.equal(run(), false);
});

test('builds after an uncommitted edit, a new untracked file and a deletion', (t) => {
  const { root, write, run } = checkout(t);
  run();

  write('src/page.astro', 'changed\n');
  assert.equal(run(), true, 'an uncommitted edit');

  write('src/new.astro', 'new\n');
  assert.equal(run(), true, 'an untracked file');

  rmSync(join(root, 'src/page.astro'));
  assert.equal(run(), true, 'a deleted tracked file');
  assert.equal(run(), false);
});

test('does not build for a change to a spec, a golden or a root markdown file', (t) => {
  const { write, run } = checkout(t);
  run();

  write('tests/page.spec.ts', 'changed\n');
  write('tests/a11y/__snapshots__/page.aria.yml', 'golden\n');
  write('README.md', 'changed\n');
  assert.equal(run(), false);
});

test('builds when dist/ holds a drafts build and drafts are now off', (t) => {
  const { run } = checkout(t);
  assert.equal(run({ SHOW_DRAFTS: 'true' }), true);
  assert.equal(run(), true);
});

test('builds when the build output is incomplete', (t) => {
  const { root, run } = checkout(t);
  run();

  rmSync(join(root, '.vercel'), { recursive: true });
  assert.equal(run(), true, 'no render function');

  writeFileSync(join(root, 'dist/client/build-stamp.txt'), 'sha 2026-01-01T00:00:00.000Z\n');
  assert.equal(run(), true, 'a stamp with no fingerprint');
});

test('a build that leaves no render entry fails and names the path', (t) => {
  const { root } = checkout(t);
  mkdirSync(join(root, 'dist/client'), { recursive: true });
  mkdirSync(join(root, '.vercel/output/functions/_render.func'), { recursive: true });
  writeFileSync(join(root, '.vercel/output/functions/_render.func/.vc-config.json'), '{"handler":"gone.mjs"}');
  const result = spawnSync(process.execPath, ['scripts/write-build-stamp.mjs'], { cwd: root, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /the render entry is missing: .*gone\.mjs/);
  assert.equal(existsSync(join(root, 'dist/client/build-stamp.txt')), false);
});

test('builds again after a source edit made while the build ran', (t) => {
  const { run } = checkout(t);
  run({ EDIT_DURING_BUILD: '1' });
  assert.equal(run(), true);
});

test('both a11y commands go through the staleness check, and the build records its inputs first', () => {
  const { scripts } = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
  assert.equal(scripts.a11y, 'node scripts/build-if-stale.mjs && playwright test');
  assert.match(readFileSync(join(REPO, 'scripts/update-golden.mjs'), 'utf8'), /run\('scripts\/build-if-stale\.mjs'/);
  assert.match(scripts.prebuild, /^node scripts\/check-install\.mjs && node scripts\/record-build-inputs\.mjs /);
  assert.match(scripts.build, /node scripts\/write-build-stamp\.mjs$/);
});
