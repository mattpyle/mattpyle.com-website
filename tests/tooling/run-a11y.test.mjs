import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../..', import.meta.url));

const STUB = `
const { appendFileSync, existsSync } = require('node:fs');
appendFileSync('playwright-calls.log', JSON.stringify(process.argv.slice(2)) + '\\n');
const wait = setInterval(() => {
  if (!process.env.STUB_HOLD || existsSync(process.env.STUB_HOLD)) {
    clearInterval(wait);
    process.exit(0);
  }
}, 20);
`;

function machine(t) {
  const temp = mkdtempSync(join(tmpdir(), 'run-a11y-machine-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const env = { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp };
  delete env.CI;
  delete env.STUB_HOLD;

  const checkout = (name) => {
    const root = join(temp, name);
    const write = (file, content) => {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), content);
    };
    mkdirSync(join(root, 'scripts/lib'), { recursive: true });
    copyFileSync(join(REPO, 'scripts/run-a11y.mjs'), join(root, 'scripts/run-a11y.mjs'));
    copyFileSync(join(REPO, 'scripts/lib/a11y-port.mjs'), join(root, 'scripts/lib/a11y-port.mjs'));
    write('node_modules/@playwright/test/package.json', JSON.stringify({ name: '@playwright/test', exports: { './cli': './cli.js' } }));
    write('node_modules/@playwright/test/cli.js', STUB);
    write('tests/a11y/keyboard.spec.ts', 'spec\n');
    const calls = () => {
      const log = join(root, 'playwright-calls.log');
      return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
    };
    const options = (extra) => ({ cwd: root, env: { ...env, ...extra }, encoding: 'utf8' });
    const run = (args, extra = {}) => spawnSync(process.execPath, ['scripts/run-a11y.mjs', ...args], options(extra));
    const start = (args, extra = {}) => spawn(process.execPath, ['scripts/run-a11y.mjs', ...args], options(extra));
    return { root, calls, run, start };
  };
  return { temp, env, checkout };
}

test('a run with no spec, tag or --all stops and prints one-spec and --all examples', (t) => {
  const { checkout } = machine(t);
  const { run, calls } = checkout('one');
  for (const args of [[], ['--workers=2'], ['--workers', '2'], ['--grep-invert', '@golden'], ['--shard=1/2']]) {
    const result = run(args);
    assert.notEqual(result.status, 0, args.join(' '));
    assert.match(result.stderr, /npm run a11y -- tests\/a11y\/keyboard\.spec\.ts --workers=2/);
    assert.match(result.stderr, /npm run a11y -- --all/);
  }
  assert.deepEqual(calls(), []);
});

test('a directory, a word or a missing file is not a spec', (t) => {
  const { checkout } = machine(t);
  const { run, calls } = checkout('one');
  for (const target of ['tests/a11y', '.', 'tests', 'a11y', 'spec', 'tests/a11y/missing.spec.ts', 'tests/a11y/missing.spec.ts:3']) assert.notEqual(run([target]).status, 0, target);
  assert.deepEqual(calls(), []);
});

test('a spec file, a file with a line, --grep and --list run as given', (t) => {
  const { checkout } = machine(t);
  const { run, calls } = checkout('one');
  const forms = [
    ['tests/a11y/keyboard.spec.ts', '--workers=2'],
    ['tests/a11y/keyboard.spec.ts:12'],
    ['--workers', '2', 'tests/a11y/keyboard.spec.ts'],
    ['--grep', '@golden'],
    ['-g=@axe'],
    ['--list'],
  ];
  for (const args of forms) assert.equal(run(args).status, 0, args.join(' '));
  assert.deepEqual(calls(), forms.map((args) => ['test', ...args]));
});

test('--all runs the whole suite and is not passed on', (t) => {
  const { checkout } = machine(t);
  const { run, calls } = checkout('one');
  assert.equal(run(['--all']).status, 0);
  assert.equal(run(['--all', '--grep-invert', '@golden']).status, 0);
  assert.deepEqual(calls(), [['test'], ['test', '--grep-invert', '@golden']]);
});

test('a second full run stops and names the checkout that holds the first, and a scoped run is never refused', async (t) => {
  const { temp, checkout } = machine(t);
  const first = checkout('first');
  const second = checkout('second');
  const hold = join(temp, 'release');

  const holder = first.start(['--all'], { STUB_HOLD: hold });
  const exited = new Promise((resolve) => holder.on('exit', resolve));
  t.after(() => {
    holder.kill();
  });
  for (let i = 0; i < 500 && first.calls().length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(first.calls().length, 1);

  const refused = second.run(['--all']);
  assert.notEqual(refused.status, 0);
  assert.ok(refused.stderr.includes(first.root), refused.stderr);
  assert.deepEqual(second.calls(), []);

  assert.equal(second.run(['tests/a11y/keyboard.spec.ts']).status, 0);

  writeFileSync(hold, '');
  assert.equal(await exited, 0);
  assert.equal(second.run(['--all']).status, 0);
});

test('a lock left by a killed run, or an old one, does not block a full run', (t) => {
  const { temp, checkout } = machine(t);
  const { run, calls } = checkout('one');
  const lock = join(temp, 'mattpyle-a11y-full-run.lock');

  writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, checkout: 'gone', started: Date.now() }));
  assert.equal(run(['--all']).status, 0);
  assert.equal(existsSync(lock), false);

  writeFileSync(lock, JSON.stringify({ pid: process.pid, checkout: 'old', started: Date.now() - 60 * 60 * 1000 }));
  assert.equal(run(['--all']).status, 0);
  assert.equal(calls().length, 2);
});

test('with CI set every form runs as it did, and takes no lock', (t) => {
  const { temp, checkout } = machine(t);
  const { run, calls } = checkout('one');
  const forms = [[], ['--shard=1/2', '--grep-invert', '@golden'], ['tests/a11y']];
  for (const args of forms) assert.equal(run(args, { CI: 'true' }).status, 0, args.join(' '));
  assert.deepEqual(calls(), forms.map((args) => ['test', ...args]));
  assert.equal(existsSync(join(temp, 'mattpyle-a11y-full-run.lock')), false);
});

test('a port the OS refuses stops the run before Playwright starts, naming the port', (t) => {
  const { checkout } = machine(t);
  const { root, run, calls } = checkout('one');
  copyFileSync(join(REPO, 'scripts/lib/a11y-port.mjs'), join(root, 'scripts/lib/a11y-port-real.mjs'));
  writeFileSync(
    join(root, 'scripts/lib/a11y-port.mjs'),
    [
      "import { a11yPort, unbindableMessage } from './a11y-port-real.mjs';",
      'export async function assertA11yPortBindable() {',
      "  console.error(unbindableMessage(a11yPort(), 'EACCES'));",
      '  process.exit(1);',
      '}',
    ].join('\n'),
  );
  for (const args of [['tests/a11y/keyboard.spec.ts'], ['--all']]) {
    const result = run(args);
    assert.notEqual(result.status, 0, args.join(' '));
    assert.match(result.stderr, /cannot listen on 127\.0\.0\.1:\d+ \(EACCES\)/);
    assert.match(result.stderr, /derived from the checkout path/);
  }
  assert.deepEqual(calls(), []);
});

test('both a11y scripts go through the wrapper', () => {
  const { scripts } = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
  assert.equal(scripts.a11y, 'node scripts/run-a11y.mjs --build-first');
  assert.equal(scripts['a11y:run'], 'node scripts/run-a11y.mjs');
});
