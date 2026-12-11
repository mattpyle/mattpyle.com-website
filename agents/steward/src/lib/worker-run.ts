import type { State } from '@temporalio/worker';

export interface RunnableWorker {
  run(): Promise<void>;
  getState(): State;
  shutdown(): void;
}

export interface WorkerRun {
  settled: Promise<unknown[]>;
  stopAll(): void;
}

export function runWorkers(workers: readonly RunnableWorker[]): WorkerRun {
  const stopAll = () => {
    for (const each of workers) if (each.getState() === 'RUNNING') each.shutdown();
  };
  const runs = workers.map((each) => each.run());
  for (const run of runs) run.catch(stopAll);
  const settled = Promise.allSettled(runs).then((results) =>
    results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : [])),
  );
  return { settled, stopAll };
}

export function describeWorkerFailure(reason: unknown): string {
  return reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason);
}
