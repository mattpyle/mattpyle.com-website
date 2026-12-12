import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const TEMPORAL_KEY = 'stand-in-temporal-key';
const ANTHROPIC_KEY = 'stand-in-anthropic-key';

function run(mode: string) {
  const child = spawnSync(
    process.execPath,
    ['--import', 'tsx', fileURLToPath(new URL('./helpers/log-child.ts', import.meta.url)), mode],
    { encoding: 'utf8', timeout: 60_000, env: { ...process.env, TEMPORAL_API_KEY: TEMPORAL_KEY, ANTHROPIC_API_KEY: ANTHROPIC_KEY } },
  );
  const lines = child.stdout.trimEnd().split('\n').map((line) => JSON.parse(line));
  return { ...child, lines };
}

test('every entry is one JSON line on stdout at its own level, with no key', () => {
  const { status, stdout, stderr, lines } = run('write');
  assert.equal(status, 0, stderr);
  assert.equal(stderr, '');
  assert.deepEqual(lines.map((l) => `${l.level}: ${l.message}`).sort(), [
    'error: an error line',
    'error: two\nlines',
    'info: an info line',
    'info: the worker itself',
    'warn: a warn line',
    'warn: model x is old',
  ]);
  const byMessage = (message: string) => lines.find((l) => l.message === message);
  assert.equal(byMessage('an info line').state, 'DRAINING');
  assert.equal(byMessage('a warn line').attempts, '2');
  const { error } = byMessage('an error line');
  assert.equal(error.message, 'broke');
  assert.match(error.stack, /^Error: broke\n\s+at /);
  assert.equal(error.cause.message, 'key [redacted]');
  assert.doesNotMatch(stdout, new RegExp(`${TEMPORAL_KEY}|${ANTHROPIC_KEY}`));
});

for (const [mode, message] of [
  ['throw', 'boom [redacted]'],
  ['reject', 'lost'],
] as const) {
  test(`an uncaught ${mode} is one JSON error line and exit code 1`, () => {
    const { status, stdout, stderr, lines } = run(mode);
    assert.equal(status, 1);
    assert.equal(stderr, '');
    assert.equal(lines.length, 1, stdout);
    assert.equal(lines[0].level, 'error');
    assert.equal(lines[0].message, 'uncaught error');
    assert.equal(lines[0].error.message, message);
    assert.match(lines[0].error.stack, /\n\s+at /);
  });
}
