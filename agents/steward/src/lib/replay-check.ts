import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DefaultLogger, bundleWorkflowCode } from '@temporalio/worker';
import { OWN_TARGET, QUEUE_AUDIT, QUEUE_FINDINGS, localWorkerQueues, temporalChoice, type TemporalTarget } from '../config.js';
import { clientSource, formatReplayReport, replayOpenRuns, type ReplayGateReport } from './replay-gate.js';
import { PatchUse, patchedAnswerSinks, patchesInCode, reportPatchedAnswers } from './patch-use.js';
import { openTemporal, verbOnlyReads, type TemporalVerb } from './temporal-verbs.js';

export const DEFAULT_WORKFLOWS_FILE = fileURLToPath(new URL('../workflows/index.ts', import.meta.url));
export const PUBLIC_WORKFLOWS_FILE = fileURLToPath(new URL('../workflows/public-audit.ts', import.meta.url));
export const DEFAULT_REPLAY_QUEUES: readonly string[] = [QUEUE_AUDIT, QUEUE_FINDINGS, ...localWorkerQueues(true)];
export const PUBLIC_REPLAY_QUEUES: readonly string[] = [QUEUE_AUDIT];

export interface ReplayCheckOptions {
  verb: TemporalVerb;
  queues: readonly string[];
  workflowsPath: string;
  target?: TemporalTarget;
  print: (line: string) => void;
}

export function replayCheckExitCode(report: ReplayGateReport): number {
  if (report.failures.length > 0) return 1;
  return report.outcome === 'could-not-verify' ? 2 : 0;
}

export async function runReplayCheck(options: ReplayCheckOptions): Promise<ReplayGateReport> {
  const target = options.target ?? OWN_TARGET;
  const { keyName, keyLine } = temporalChoice(verbOnlyReads(options.verb), target);
  const server = keyName ? 'Temporal Cloud' : 'local dev server';
  options.print(`target: ${target.address}, namespace ${target.namespace}, ${server}, ${keyLine}`);
  const bundleStarted = Date.now();
  const bundle = await bundleWorkflowCode({
    workflowsPath: options.workflowsPath,
    logger: new DefaultLogger('ERROR'),
    webpackConfigHook: reportPatchedAnswers,
  });
  options.print(`bundled ${options.workflowsPath} in ${Date.now() - bundleStarted} ms`);
  const client = await openTemporal(options.verb, () => {}, target);
  try {
    const patches = new PatchUse();
    const source = clientSource(client);
    const report = await replayOpenRuns({
      source: {
        list: source.list,
        fetchHistory: async (run) => {
          const history = await source.fetchHistory(run);
          patches.holds(run.runId, history as Parameters<PatchUse['holds']>[1]);
          return history;
        },
      },
      bundle,
      queues: options.queues,
      sinks: patchedAnswerSinks((runId, id, value) => patches.answered(runId, id, value)),
    });
    for (const line of formatReplayReport(report, options.queues)) options.print(line);
    if (!DEFAULT_REPLAY_QUEUES.every((queue) => options.queues.includes(queue))) return report;
    const everyRunReplayed = report.outcome === 'verified' && report.checked === report.listed && report.failures.length + report.stillFailing.length === 0;
    const lines = everyRunReplayed
      ? patches.report(patchesInCode(path.dirname(options.workflowsPath)))
      : ['patches: not worked out, because not every open run replayed'];
    for (const line of lines) options.print(line);
    return report;
  } finally {
    await client.connection.close();
  }
}
