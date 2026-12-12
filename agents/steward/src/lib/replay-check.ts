import { fileURLToPath } from 'node:url';
import { DefaultLogger, bundleWorkflowCode } from '@temporalio/worker';
import { NAMESPACE, QUEUE_AUDIT, QUEUE_FINDINGS, TEMPORAL_ADDRESS, temporalChoice } from '../config.js';
import { clientSource, formatReplayReport, replayOpenRuns, type ReplayGateReport } from './replay-gate.js';
import { openTemporal, verbOnlyReads, type TemporalVerb } from './temporal-verbs.js';

export const DEFAULT_WORKFLOWS_FILE = fileURLToPath(new URL('../workflows/index.ts', import.meta.url));
export const PUBLIC_WORKFLOWS_FILE = fileURLToPath(new URL('../workflows/public-audit.ts', import.meta.url));
export const DEFAULT_REPLAY_QUEUES: readonly string[] = [QUEUE_AUDIT, QUEUE_FINDINGS];
export const PUBLIC_REPLAY_QUEUES: readonly string[] = [QUEUE_AUDIT];

export interface ReplayCheckOptions {
  verb: TemporalVerb;
  queues: readonly string[];
  workflowsPath: string;
  print: (line: string) => void;
}

export function replayCheckExitCode(report: ReplayGateReport): number {
  if (report.failures.length > 0) return 1;
  return report.outcome === 'could-not-verify' ? 2 : 0;
}

export async function runReplayCheck(options: ReplayCheckOptions): Promise<ReplayGateReport> {
  const { keyName, keyLine } = temporalChoice(verbOnlyReads(options.verb));
  const server = keyName ? 'Temporal Cloud' : 'local dev server';
  options.print(`target: ${TEMPORAL_ADDRESS}, namespace ${NAMESPACE}, ${server}, ${keyLine}`);
  const bundleStarted = Date.now();
  const bundle = await bundleWorkflowCode({
    workflowsPath: options.workflowsPath,
    logger: new DefaultLogger('ERROR'),
  });
  options.print(`bundled ${options.workflowsPath} in ${Date.now() - bundleStarted} ms`);
  const client = await openTemporal(options.verb, () => {});
  try {
    const report = await replayOpenRuns({
      source: clientSource(client),
      bundle,
      queues: options.queues,
    });
    for (const line of formatReplayReport(report, options.queues)) options.print(line);
    return report;
  } finally {
    await client.connection.close();
  }
}
