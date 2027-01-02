import { ApplicationFailure } from '@temporalio/activity';

type Activity = (...args: unknown[]) => unknown;

const INTERRUPTIONS_PER_STEP = 2;

export function interruptEachStep(
  activities: Record<string, unknown>,
  stepOf: (activity: string, firstArg: unknown) => string,
): { interruptible: Record<string, unknown>; interrupted: Map<string, number> } {
  const interrupted = new Map<string, number>();
  const interruptible = Object.fromEntries(
    Object.entries(activities).map(([name, run]) => [
      name,
      async (...args: unknown[]) => {
        const step = stepOf(name, args[0]);
        const soFar = interrupted.get(step) ?? 0;
        if (soFar === INTERRUPTIONS_PER_STEP) return (run as Activity)(...args);
        interrupted.set(step, soFar + 1);
        throw ApplicationFailure.create({ message: 'Worker is shutting down', type: 'WorkerShutdown' });
      },
    ]),
  );
  return { interruptible, interrupted };
}
