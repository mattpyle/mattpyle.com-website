import { subscribe, unsubscribe } from 'node:diagnostics_channel';

export const SPARE_SERVER_ENV = 'STEWARD_SPARE_TEST_SERVER';

export interface Stoppable {
  teardown(): Promise<void>;
}

export function sparesOn(env: Record<string, string | undefined> = process.env): boolean {
  const inTestFile = (env.NODE_TEST_CONTEXT ?? '') !== '';
  const inCi = (env.CI ?? '') !== '';
  return inTestFile && !inCi && env[SPARE_SERVER_ENV] !== '0';
}

let launches = false;

export function thisFileLaunchesProcesses(): void {
  launches = true;
}

export const LAUNCH_BESIDE_A_SPARE =
  'This file launched a process after a spare test server started. On Windows the server can inherit the output pipes of a process launched at the same moment, and the launch then never ends. Call thisFileLaunchesProcesses() from tests/helpers/spare-server.ts at the top of the file.';

export function onLaunchBesideSpare(started: () => boolean, fail: (err: Error) => void): () => void {
  const onLaunch = () => {
    if (started()) fail(new Error(LAUNCH_BESIDE_A_SPARE));
  };
  subscribe('child_process', onLaunch);
  return () => {
    unsubscribe('child_process', onLaunch);
  };
}

export function withSpare<T extends Stoppable>(
  start: () => Promise<T>,
  allowed: () => boolean = () => !launches,
): { next: () => Promise<T>; stop: () => Promise<void>; started: () => boolean } {
  let calls = 0;
  let started = false;
  let stopped = false;
  let spare: Promise<T> | undefined;
  return {
    next() {
      calls += 1;
      const handedOver = spare ?? start();
      spare = undefined;
      if (calls >= 2 && !stopped && allowed()) {
        started = true;
        spare = start();
        spare.catch(() => undefined);
      }
      return handedOver;
    },
    started: () => started,
    async stop() {
      stopped = true;
      const unused = spare;
      spare = undefined;
      const server = await unused?.catch(() => undefined);
      await server?.teardown();
    },
  };
}
