import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { runInProcess } from '../helpers/cli.js';

test('a command run in the test\'s process ends at its first exit, with that code', async () => {
  const answer = await runInProcess(['stand-in'], async (_argv, onError) => {
    console.error('refused');
    await Promise.resolve().then(() => process.exit(3)).catch(onError);
  });
  assert.deepEqual(answer, { code: 3, stdout: '', stderr: 'refused\n', out: 'refused\n' });
});

test('a command that catches the exit and carries on fails the test', async () => {
  const silent = runInProcess(['stand-in'], async () => {
    try {
      process.exit(1);
    } catch {
    }
  });
  await assert.rejects(silent, /nothing catches the exit/);
  const talking = runInProcess(['stand-in'], async () => {
    try {
      process.exit(1);
    } catch {
      console.log('still here');
    }
  });
  await assert.rejects(talking, /does nothing after process\.exit/);
  const wrapping = runInProcess(['stand-in'], async (_argv, onError) => {
    try {
      process.exit(1);
    } catch (err) {
      onError?.(new Error('wrapped', { cause: err }));
    }
  });
  await assert.rejects(wrapping, /does nothing after process\.exit/);
});

test('a command that reaches the network or another process fails the test, even when it catches the error', async () => {
  const connecting = runInProcess(['stand-in'], async () => {
    try {
      net.connect(9, '127.0.0.1');
    } catch {
    }
  });
  await assert.rejects(connecting, /stays inside the process/);
  const fetching = runInProcess(['stand-in'], async () => {
    await fetch('http://127.0.0.1:59999/').catch(() => undefined);
  });
  await assert.rejects(fetching, /stays inside the process/);
  const spawning = runInProcess(['stand-in'], async () => {
    try {
      spawn(process.execPath, ['--version']);
    } catch {
    }
  });
  await assert.rejects(spawning, /stays inside the process/);
});
