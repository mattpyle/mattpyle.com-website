import { Context } from '@temporalio/activity';
import { bounded } from './test-env.js';

type Activities = Record<string, unknown>;

interface StoppedWorkersInput<T> {
  activities: Activities;
  stopsPerStep: number;
  stepOf: (activity: string, firstArg: unknown) => string;
  createWorker: (activities: Activities) => Promise<{ runUntil<R>(promise: Promise<R>): Promise<R> }>;
  run: () => Promise<T>;
}

export async function runWithStoppedWorkers<T>(input: StoppedWorkersInput<T>): Promise<{ result: T; steps: string[]; stops: number }> {
  const stopsByStep = new Map<string, number>();
  let stopWorker = (): void => {};

  const stoppedFirst = (name: string, run: (...args: unknown[]) => unknown) => async (...args: unknown[]) => {
    const step = input.stepOf(name, args[0]);
    const stopsSoFar = stopsByStep.get(step) ?? 0;
    if (stopsSoFar < input.stopsPerStep) {
      stopsByStep.set(step, stopsSoFar + 1);
      stopWorker();
      await Context.current().cancelled;
    }
    return run(...args);
  };
  const activities = Object.fromEntries(
    Object.entries(input.activities).map(([name, run]) => [name, stoppedFirst(name, run as (...args: unknown[]) => unknown)]),
  );

  const finished = bounded(input.run());
  for (let stops = 0; ; stops++) {
    const stopped = new Promise<'stopped'>((resolve) => {
      stopWorker = () => resolve('stopped');
    });
    const worker = await input.createWorker(activities);
    const ended = await worker.runUntil(bounded(Promise.race([stopped, finished.then(() => 'finished' as const)])));
    if (ended === 'finished') return { result: await finished, steps: [...stopsByStep.keys()].sort(), stops };
  }
}
