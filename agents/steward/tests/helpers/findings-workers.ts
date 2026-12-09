import { Worker, type WorkerOptions } from '@temporalio/worker';
import { QUEUE_FINDINGS_CHECKS, QUEUE_FIX } from '../../src/config.js';
import { bounded } from './test-env.js';

export interface FindingsWorkers {
  readonly findings: Worker;
  readonly checks: Worker | undefined;
  readonly fix: Worker | undefined;
  runUntil<T>(promise: Promise<T>): Promise<T>;
}

export async function createFindingsWorkers(options: WorkerOptions): Promise<FindingsWorkers> {
  const findings = await Worker.create(options);
  const activities = options.activities as Record<string, unknown> | undefined;
  const runFindingChecks = activities?.runFindingChecks;
  const checks = runFindingChecks
    ? await Worker.create({
        connection: options.connection,
        ...(options.namespace ? { namespace: options.namespace } : {}),
        taskQueue: QUEUE_FINDINGS_CHECKS,
        activities: { runFindingChecks },
      })
    : undefined;
  const fixWork = activities?.fixWork;
  const fix = fixWork
    ? await Worker.create({
        connection: options.connection,
        ...(options.namespace ? { namespace: options.namespace } : {}),
        taskQueue: QUEUE_FIX,
        activities: { fixWork },
        ...(options.maxHeartbeatThrottleInterval ? { maxHeartbeatThrottleInterval: options.maxHeartbeatThrottleInterval } : {}),
      })
    : undefined;
  return {
    findings,
    checks,
    fix,
    runUntil: <T>(promise: Promise<T>) => {
      if (fix && checks) return fix.runUntil(checks.runUntil(findings.runUntil(bounded(promise))));
      if (fix) return fix.runUntil(findings.runUntil(bounded(promise)));
      return checks ? checks.runUntil(findings.runUntil(bounded(promise))) : findings.runUntil(bounded(promise));
    },
  };
}
