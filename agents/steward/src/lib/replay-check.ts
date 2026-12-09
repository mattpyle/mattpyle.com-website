import { fileURLToPath } from 'node:url';
import { Client, Connection } from '@temporalio/client';
import { DefaultLogger, bundleWorkflowCode } from '@temporalio/worker';
import {
  IS_TEMPORAL_CLOUD,
  NAMESPACE,
  QUEUE_AUDIT,
  QUEUE_FINDINGS,
  TEMPORAL_ADDRESS,
  temporalConnectionOptions,
} from '../config.js';
import { clientSource, formatReplayReport, replayOpenRuns, type ReplayGateReport } from './replay-gate.js';

export const DEFAULT_WORKFLOWS_FILE = fileURLToPath(new URL('../workflows/index.ts', import.meta.url));
export const PUBLIC_WORKFLOWS_FILE = fileURLToPath(new URL('../workflows/public-audit.ts', import.meta.url));
export const DEFAULT_REPLAY_QUEUES: readonly string[] = [QUEUE_AUDIT, QUEUE_FINDINGS];
export const PUBLIC_REPLAY_QUEUES: readonly string[] = [QUEUE_AUDIT];

export interface ReplayCheckOptions {
  queues: readonly string[];
  workflowsPath: string;
  print: (line: string) => void;
}

export function replayCheckExitCode(report: ReplayGateReport): number {
  if (report.failures.length > 0) return 1;
  return report.outcome === 'could-not-verify' ? 2 : 0;
}

export async function runReplayCheck(options: ReplayCheckOptions): Promise<ReplayGateReport> {
  options.print(
    `target: ${TEMPORAL_ADDRESS}, namespace ${NAMESPACE}, ${IS_TEMPORAL_CLOUD ? 'Temporal Cloud' : 'local dev server'}`,
  );
  const bundleStarted = Date.now();
  const bundle = await bundleWorkflowCode({
    workflowsPath: options.workflowsPath,
    logger: new DefaultLogger('ERROR'),
  });
  options.print(`bundled ${options.workflowsPath} in ${Date.now() - bundleStarted} ms`);
  const connection = await Connection.connect(temporalConnectionOptions());
  try {
    const report = await replayOpenRuns({
      source: clientSource(new Client({ connection, namespace: NAMESPACE })),
      bundle,
      queues: options.queues,
    });
    for (const line of formatReplayReport(report, options.queues)) options.print(line);
    return report;
  } finally {
    await connection.close();
  }
}
