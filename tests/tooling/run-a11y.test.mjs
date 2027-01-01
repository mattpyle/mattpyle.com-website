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

function assertExit(result, expected) {
  const said = [
    `${result.args.join(' ')}: expected the run that ${expected}`,
    `status ${result.status}, signal ${result.signal}, spawn error ${result.error?.message}`,
    'stderr:',
    result.stderr,
    'stdout:',
    result.stdout,
  ];
  assert.equal(result.status === 0 ? 'passes' : 'fails', expected, said.join('\n'));
}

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
      const finishedLines = existsSync(log) ? readFileSync(log, 'utf8').split('\n').slice(0, -1) : [];
      return finishedLines.map((line) => JSON.parse(line));
    };
    const options = (extra) => ({ cwd: root, env: { ...env, ...extra }, encoding: 'utf8' });
    const run = (args, extra = {}) => ({ ...spawnSync(process.execPath, ['scripts/run-a11y.mjs', ...args], options(extra)), args });
    const start = (args, extra = {}) => {
      const child = spawn(process.execPath, ['scripts/run-a11y.mjs', ...args], options(extra));
      const result = { args, stdout: '', stderr: '' };
      for (const stream of ['stdout', 'stderr']) child[stream].setEncoding('utf8').on('data', (chunk) => (result[stream] += chunk));
      const exited = new Promise((resolve) => child.on('close', (status, signal) => resolve({ ...result, status, signal })));
      return { child, exited };
    };
    return { root, calls, run, start };
  };
  return { temp, env, checkout };
}

test('a failed exit-code assertion carries what the child said', () => {
  const script = "console.log('known stdout line'); console.error('known stderr line'); process.exit(1)";
  const result = { ...spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' }), args: ['--list'] };
  assert.throws(() => assertExit(result, 'passes'), /known stderr line/);
  assert.throws(() => assertExit(result, 'passes'), /known stdout line/);
  assertExit(result, 'fails');
});

test('a run with no spec, tag or --all stops and prints one-spec and --all examples', (t) => {
  const { checkout } = machine(t);
  const { run, calls } = checkout('one');
  for (const args of [[], ['--workers=2'], ['--workers', '2'], ['--grep-invert', '@golden'], ['--shard=1/2']]) {
    const result = run(args);
    assertExit(result, 'fails');
    assert.match(result.stderr, /npm run a11y -- tests\/a11y\/keyboard\.spec\.ts --workers=2/);
    assert.match(result.stderr, /npm run a11y -- --all/);
  }
  assert.deepEqual(calls(), []);
});

test('a directory, a word or a missing file is not a spec', (t) => {
  const { checkout } = machine(t);
  const { run, calls } = checkout('one');
  for (const target of ['tests/a11y', '.', 'tests', 'a11y', 'spec', 'tests/a11y/missing.spec.ts', 'tests/a11y/missing.spec.ts:3']) assertExit(run([target]), 'fails');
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
  for (const args of forms) assertExit(run(args), 'passes');
  assert.deepEqual(calls(), forms.map((args) => ['test', ...args]));
});

test('--all runs the whole suite and is not passed on', (t) => {
  const { checkout } = machine(t);
  const { run, calls } = checkout('one');
  assertExit(run(['--all']), 'passes');
  assertExit(run(['--all', '--grep-invert', '@golden']), 'passes');
  assert.deepEqual(calls(), [['test'], ['test', '--grep-invert', '@golden']]);
});

test('a call is counted once its line is written, not while the log is empty or half written', (t) => {
  const { root, calls } = machine(t).checkout('one');
  const log = join(root, 'playwright-calls.log');
  for (const [content, expected] of [['', []], ['["te', []], ['["test"]\n["te', [['test']]]]) {
    writeFileSync(log, content);
    assert.deepEqual(calls(), expected);
  }
});

test('a second full run stops and names the checkout that holds the first, and a scoped run is never refused', async (t) => {
  const { temp, checkout } = machine(t);
  const first = checkout('first');
  const second = checkout('second');
  const hold = join(temp, 'release');

  const { child: holder, exited } = first.start(['--all'], { STUB_HOLD: hold });
  t.after(() => {
    holder.kill();
    holder.stdout.destroy();
    holder.stderr.destroy();
  });
  for (let i = 0; i < 500 && first.calls().length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(first.calls().length, 1);

  const refused = second.run(['--all']);
  assertExit(refused, 'fails');
  assert.ok(refused.stderr.includes(first.root), refused.stderr);
  assert.deepEqual(second.calls(), []);

  assertExit(second.run(['tests/a11y/keyboard.spec.ts']), 'passes');

  writeFileSync(hold, '');
  assertExit(await exited, 'passes');
  assertExit(second.run(['--all']), 'passes');
});

test('a lock left by a killed run, or an old one, does not block a full run', (t) => {
  const { temp, checkout } = machine(t);
  const { run, calls } = checkout('one');
  const lock = join(temp, 'mattpyle-a11y-full-run.lock');

  writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, checkout: 'gone', started: Date.now() }));
  assertExit(run(['--all']), 'passes');
  assert.equal(existsSync(lock), false);

  writeFileSync(lock, JSON.stringify({ pid: process.pid, checkout: 'old', started: Date.now() - 60 * 60 * 1000 }));
  assertExit(run(['--all']), 'passes');
  assert.equal(calls().length, 2);
});

test('with CI set every form runs as it did, and takes no lock', (t) => {
  const { temp, checkout } = machine(t);
  const { run, calls } = checkout('one');
  const forms = [[], ['--shard=1/2', '--grep-invert', '@golden'], ['tests/a11y']];
  for (const args of forms) assertExit(run(args, { CI: 'true' }), 'passes');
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
    assertExit(result, 'fails');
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
