import assert from 'node:assert/strict';
import { ChildProcess, execFile } from 'node:child_process';
import dgram from 'node:dgram';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Connection } from '@temporalio/client';
import { NativeConnection } from '@temporalio/worker';
import { exitWithError, runCli } from '../../src/cli-program.js';

export const STEWARD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const CLI = path.join(STEWARD, 'src', 'cli.ts');

export interface CliAnswer {
  code: number;
  stdout: string;
  stderr: string;
  out: string;
}

export function launchCli(args: readonly string[]): Promise<CliAnswer> {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, ['--import', 'tsx', CLI, ...args], { cwd: STEWARD }, (_err, stdout, stderr) =>
      resolve({ code: child.exitCode ?? -1, stdout, stderr, out: `${stdout}${stderr}` }),
    );
  });
}

class Exited extends Error {}

type Patched = Record<string, unknown>;

export async function runInProcess(args: readonly string[], run: typeof runCli = runCli): Promise<CliAnswer> {
  const answer: CliAnswer = { code: 0, stdout: '', stderr: '', out: '' };
  const outside: string[] = [];
  const afterExit: string[] = [];
  let exited: Exited | undefined;
  let unwound = false;

  const undo: (() => void)[] = [];
  const replace = (target: object, name: string, value: unknown) => {
    const own = Object.getOwnPropertyDescriptor(target, name);
    Object.defineProperty(target, name, { value, configurable: true, writable: true });
    undo.push(() => (own ? Object.defineProperty(target, name, own) : delete (target as Patched)[name]));
  };
  const refuse = (what: string) => () => {
    outside.push(what);
    throw new Error(`a command run in the test's process reached for ${what}`);
  };
  const capture = (stream: NodeJS.WriteStream, name: 'stdout' | 'stderr') => {
    const write = stream.write;
    replace(stream, 'write', function (this: NodeJS.WriteStream, chunk: unknown, ...rest: unknown[]) {
      if (typeof chunk !== 'string') return Reflect.apply(write, stream, [chunk, ...rest]);
      if (exited) afterExit.push(`wrote ${JSON.stringify(chunk)}`);
      answer[name] += chunk;
      const done = rest.find((arg) => typeof arg === 'function') as (() => void) | undefined;
      if (done) process.nextTick(done);
      return true;
    });
  };

  const exitCode = process.exitCode;
  process.exitCode = undefined;
  capture(process.stdout, 'stdout');
  capture(process.stderr, 'stderr');
  replace(net.Socket.prototype, 'connect', refuse('the network'));
  replace(dgram.Socket.prototype, 'send', refuse('the network'));
  replace(ChildProcess.prototype, 'spawn', refuse('another process'));
  replace(Connection, 'connect', refuse('Temporal'));
  replace(Connection, 'lazy', refuse('Temporal'));
  replace(NativeConnection, 'connect', refuse('Temporal'));
  replace(process, 'exit', (code?: number) => {
    if (exited) {
      afterExit.push(`called process.exit(${code})`);
      throw exited;
    }
    answer.code = Number(code ?? process.exitCode ?? 0);
    exited = new Exited(`process.exit(${answer.code})`);
    throw exited;
  });

  try {
    await run([process.execPath, CLI, ...args], (err) => {
      if (exited && err === exited) unwound = true;
      else exitWithError(err);
    });
    if (!exited) answer.code = Number(process.exitCode ?? 0);
  } catch (err) {
    if (!exited || err !== exited) throw err;
    unwound = true;
  } finally {
    for (const restore of undo.reverse()) restore();
    process.exitCode = exitCode;
  }

  const command = `steward ${args.join(' ')}`;
  assert.deepEqual(outside, [], `${command} stays inside the process`);
  assert.deepEqual(afterExit, [], `${command} does nothing after process.exit`);
  assert.equal(unwound, exited !== undefined, `${command} ends at process.exit, and nothing catches the exit`);
  return { ...answer, out: `${answer.stdout}${answer.stderr}` };
}
