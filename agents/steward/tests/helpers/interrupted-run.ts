import { ApplicationFailure, Context } from '@temporalio/activity';
import { bounded } from './test-env.js';

type Activities = Record<string, unknown>;

const INTERRUPTIONS_PER_STEP = 2;

interface InterruptedRunInput<T> {
  activities: Activities;
  stepOf: (activity: string, firstArg: unknown) => string;
  stopWorkerIn: string;
  createWorker: (activities: Activities) => Promise<{ runUntil<R>(promise: Promise<R>): Promise<R> }>;
  run: () => Promise<T>;
}

export async function runInterrupted<T>(input: InterruptedRunInput<T>): Promise<{ result: T; interrupted: string[]}> {
  const interruptions = new Map<string, number>();
  let stopWorker = (): void => {};
  const stopped = new Promise<void>((resolve) => {
    stopWorker = resolve;
  });

  const interruptedFirst = (name: string, run: (...args: unknown[]) => unknown) => async (...args: unknown[]) => {
    const step = input.stepOf(name, args[0]);
    const soFar = interruptions.get(step) ?? 0;
    if (soFar < INTERRUPTIONS_PER_STEP) {
      interruptions.set(step, soFar + 1);
      if (step === input.stopWorkerIn && soFar === 0) {
        stopWorker();
        await Context.current().cancelled;
      }
      throw ApplicationFailure.create({ message: 'Worker is shutting down', type: 'WorkerShutdown' });
    }
    return run(...args);
  };
  const activities = Object.fromEntries(
    Object.entries(input.activities).map(([name, run]) => [name, interruptedFirst(name, run as (...args: unknown[]) => unknown)]),
  );

  const finished = bounded(input.run());
  await (await input.createWorker(activities)).runUntil(bounded(Promise.race([stopped, finished])));
  const result = await (await input.createWorker(activities)).runUntil(finished);
  return { result, interrupted: [...interruptions].filter(([, times]) => times === INTERRUPTIONS_PER_STEP).map(([step]) => step).sort() };
}
