import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const dockerfile = fs.readFileSync(new URL('../../Dockerfile', import.meta.url), 'utf8');

function lastInstruction(name: string): string {
  const lines = dockerfile.split('\n').filter((line) => line.startsWith(`${name} `));
  const last = lines.at(-1);
  assert.ok(last, `the Dockerfile has no ${name}`);
  return last.slice(name.length + 1).trim();
}

function execForm(name: string): string[] {
  const value = lastInstruction(name);
  assert.ok(value.startsWith('['), `${name} is in shell form, which puts sh between dumb-init and the worker`);
  return JSON.parse(value) as string[];
}

test('a stop signal reaches the worker: dumb-init signals one process, and nothing sits between it and node', () => {
  assert.deepEqual(execForm('ENTRYPOINT'), ['dumb-init', '--single-child', '--']);
  assert.equal(execForm('CMD')[0], 'node');
});

test('the fatal error report of the start command holds no environment variable', () => {
  const cmd = execForm('CMD');
  const flags = cmd.slice(1, cmd.indexOf('--import'));
  const standIn = ['stand', 'in', 'value', 'for', 'a', 'secret'].join('-');
  const res = spawnSync(
    process.execPath,
    ['--max-old-space-size=30', ...flags, '-e', 'const held = []; for (;;) held.push(new Array(1e5).fill(Math.random()));'],
    { encoding: 'utf8', env: { ...process.env, STEWARD_STAND_IN: standIn }, timeout: 60_000 },
  );
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /"trigger":"OOMError"/, 'Node wrote its report to stderr');
  assert.ok(!res.stderr.includes(standIn), 'the report holds the value of an environment variable');
});
