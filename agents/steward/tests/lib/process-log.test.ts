import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readOomKillCount } from '../../src/lib/process-log.js';

const WORKSPACE = fileURLToPath(new URL('../../', import.meta.url));
const MODULE = new URL('../../src/lib/process-log.ts', import.meta.url).href;

function child(body: string): { status: number | null; lines: Array<Record<string, unknown>>; stderr: string } {
  const script = `import { logProcessEnds } from ${JSON.stringify(MODULE)};\nlogProcessEnds();\n${body}`;
  const res = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: WORKSPACE,
    encoding: 'utf8',
    env: { ...process.env, STEWARD_LOG_LEVEL: 'info' },
    timeout: 30_000,
  });
  const lines = res.stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  return { status: res.status, lines, stderr: res.stderr };
}

test('process.exit logs the exit code before the process is gone', () => {
  const { status, lines } = child('process.exit(3);');
  assert.equal(status, 3);
  assert.deepEqual(lines.map((line) => [line.msg, line.exitCode]), [['worker process exit', 3]]);
});

test('an uncaught exception logs its name, message and stack only, and Node still ends the process', () => {
  const { status, lines, stderr } = child(
    "setTimeout(() => { throw Object.assign(new RangeError('out of range'), { token: 'held-by-the-error' }); }, 0);",
  );
  assert.equal(status, 1);
  assert.match(stderr, /RangeError: out of range/);
  const line = lines.find((each) => each.msg === 'uncaught exception');
  assert.ok(line, 'the exception is logged');
  assert.equal(line.origin, 'uncaughtException');
  const error = line.error as Record<string, unknown>;
  assert.deepEqual(Object.keys(error).sort(), ['message', 'name', 'stack']);
  assert.equal(error.name, 'RangeError');
  assert.equal(error.message, 'out of range');
  assert.ok(!JSON.stringify(lines).includes('held-by-the-error'));
});

test('the oom_kill count is read from memory.events, and is null when there is none', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-oom-'));
  try {
    const file = path.join(dir, 'memory.events');
    await fs.writeFile(file, 'low 0\nhigh 0\nmax 4\noom 2\noom_kill 1\noom_group_kill 0\n');
    assert.equal(await readOomKillCount(file), 1);
    await fs.writeFile(file, 'low 0\n');
    assert.equal(await readOomKillCount(file), null);
    assert.equal(await readOomKillCount(path.join(dir, 'absent')), null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
