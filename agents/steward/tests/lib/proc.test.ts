import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { log } from '../../src/lib/logger.js';
import { killTree, runCancellable } from '../../src/lib/proc.js';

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
  setTimeout(() => limit.abort(), 1_500);
  const res = await runCancellable(process.execPath, [HOLDER], {
    signal: limit.signal,
    onKill: async () => void steps.push('kill step'),
    settleMs: 300,
  });
  stopHolder(res.output);
  assert.match(res.output, /holder \d+/, 'the pipe holder started before the kill');
  assert.equal(res.exitCode, -1);
  assert.deepEqual(steps, ['kill step']);
});

test('the call does not return while the kill step runs, though the command has closed', { timeout: 30_000 }, async () => {
  let finished = false;
  await runCancellable(process.execPath, ['-e', 'setTimeout(() => {}, 15_000)'], {
    signal: AbortSignal.abort(),
    onKill: async () => {
      await sleep(1_000);
      finished = true;
    },
  });
  assert.ok(finished, 'a later command would be stopped by a kill step still running');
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
