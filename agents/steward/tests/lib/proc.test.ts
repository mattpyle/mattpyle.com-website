import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import diagnostics from 'node:diagnostics_channel';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { log } from '../../src/lib/logger.js';
import { killTree, runCancellable } from '../../src/lib/proc.js';
import { gate, untilFileHolds } from '../helpers/until.js';

let folder: string;

before(async () => {
  folder = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-proc-'));
});

after(async () => {
  await fs.rm(folder, { recursive: true, force: true });
});

test('runCancellable keeps stdout and stderr apart, and together in the order they arrived', async () => {
  const script = [
    "process.stdout.write('one\\n');",
    "setTimeout(() => process.stderr.write('two\\n'), 50);",
    "setTimeout(() => { process.stdout.write('three\\n'); process.exitCode = 3; }, 100);",
  ].join(' ');
  const res = await runCancellable(process.execPath, ['-e', script]);
  assert.equal(res.exitCode, 3);
  assert.equal(res.stdout, 'one\nthree\n');
  assert.equal(res.stderr, 'two\n');
  assert.equal(res.output, 'one\ntwo\nthree\n');
});

const HOLDER = fileURLToPath(new URL('../fixtures/pipe-holder.mjs', import.meta.url));

function stopHolder(output: string): void {
  const pid = Number(output.match(/holder (\d+)/)?.[1]);
  if (pid) killTree(pid);
}

test('a killed command whose pipes stay open is given up on, after the kill step', { timeout: 30_000 }, async () => {
  const steps: string[] = [];
  const limit = new AbortController();
  const started = path.join(folder, 'holder-started');
  const running = runCancellable(process.execPath, [HOLDER], {
    env: { PIPE_HOLDER_STARTED: started },
    signal: limit.signal,
    onKill: async () => void steps.push('kill step'),
    settleMs: 300,
  });
  try {
    await untilFileHolds(started);
  } finally {
    limit.abort();
    stopHolder((await running).output);
  }
  const res = await running;
  assert.match(res.output, /holder \d+/, 'the pipe holder started before the kill');
  assert.equal(res.exitCode, -1);
  assert.deepEqual(steps, ['kill step']);
});

test('the call does not return while the kill step runs, though the command has closed', { timeout: 30_000 }, async () => {
  const killStep = gate();
  const closed = new Promise<void>((resolve) => {
    const onSpawn = (message: unknown) => {
      diagnostics.unsubscribe('child_process', onSpawn);
      (message as { process: ChildProcess }).process.once('close', () => setImmediate(resolve));
    };
    diagnostics.subscribe('child_process', onSpawn);
  });
  let returned = false;
  const running = runCancellable(process.execPath, ['-e', 'setTimeout(() => {}, 15_000)'], {
    signal: AbortSignal.abort(),
    onKill: killStep.pass,
  }).then(() => {
    returned = true;
  });
  await killStep.reached;
  await closed;
  assert.equal(returned, false, 'a later command would be stopped by a kill step still running');
  killStep.open();
  await running;
});

test('a signal that was aborted before the call still kills the command', { timeout: 30_000 }, async () => {
  const res = await runCancellable(process.execPath, ['-e', 'setTimeout(() => {}, 15_000)'], { signal: AbortSignal.abort() });
  assert.notEqual(res.exitCode, 0);
});

for (const code of ['EPERM', 'ESRCH']) {
  test(`a kill that fails with ${code} ${code === 'ESRCH' ? 'says nothing: the process is gone' : 'is logged once, with the pid and the code'}`, (t) => {
    const warn = t.mock.method(log, 'warn', () => {});
    t.mock.method(process, 'kill', () => {
      throw Object.assign(new Error(code), { code });
    });
    killTree(4321, 'linux');
    assert.deepEqual(
      warn.mock.calls.map((call) => call.arguments[0]),
      code === 'ESRCH' ? [] : [{ pid: 4321, code }],
    );
  });
}

test('off Windows, killTree signals the whole process group first', () => {
  const calls: Array<[number, string]> = [];
  killTree(4321, 'linux', (pid, signal) => void calls.push([pid, signal]));
  assert.deepEqual(calls, [[-4321, 'SIGKILL']]);
});

test('off Windows, killTree signals the process alone when it leads no group', () => {
  const calls: number[] = [];
  killTree(4321, 'linux', (pid) => {
    calls.push(pid);
    if (pid < 0) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
  });
  assert.deepEqual(calls, [-4321, 4321]);
});

test('off Windows, a group kill that fails is followed by the process kill, and only a failure of both is logged', (t) => {
  const warn = t.mock.method(log, 'warn', () => {});
  const calls: number[] = [];
  killTree(4321, 'linux', (pid) => {
    calls.push(pid);
    if (pid < 0) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
  });
  assert.deepEqual(calls, [-4321, 4321]);
  assert.equal(warn.mock.calls.length, 0);

  killTree(4321, 'linux', () => {
    throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
  });
  assert.deepEqual(warn.mock.calls.map((call) => call.arguments[0]), [{ pid: 4321, code: 'EPERM' }]);
});

test('off Windows, a detached process and the children it started end together', { skip: process.platform === 'win32', timeout: 30_000 }, async () => {
  const { spawn } = await import('node:child_process');
  const leader = spawn('sh', ['-c', 'sleep 60 & echo $!; wait'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const childPid = Number(await new Promise<string>((resolve) => leader.stdout!.once('data', (chunk) => resolve(String(chunk).trim()))));
  assert.ok(childPid > 0);
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  assert.ok(alive(childPid), 'the child runs before the kill');
  killTree(leader.pid);
  const deadline = Date.now() + 10_000;
  while (alive(childPid) && Date.now() < deadline) await sleep(100);
  assert.equal(alive(childPid), false, 'the child outlived the kill');
});
