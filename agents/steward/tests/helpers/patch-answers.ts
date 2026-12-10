import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { bundleWorkflowCode, Worker, type InjectedSinks, type WorkflowBundleWithSourceMap } from '@temporalio/worker';
import { loadHistory } from '../../scripts/fixture-table.js';
import { fixtureWorkflowId } from './fixture-workflow-ids.js';
import type { PatchAnswerSinks } from './patched-shim.js';

const workflowsPath = fileURLToPath(new URL('../../src/workflows/index.ts', import.meta.url));
const shimPath = fileURLToPath(new URL('./patched-shim.ts', import.meta.url));
const realWorkflowPath = createRequire(import.meta.url).resolve('@temporalio/workflow');

export interface FixtureAnswers {
  file: string;
  answers: Map<string, boolean[]>;
  error?: Error;
}

let bundle: Promise<WorkflowBundleWithSourceMap> | undefined;

export function patchedShimBundle(): Promise<WorkflowBundleWithSourceMap> {
  bundle ??= bundleWorkflowCode({
    workflowsPath,
    webpackConfigHook: (config) => ({
      ...config,
      resolve: {
        ...config.resolve,
        alias: {
          ...(config.resolve?.alias as Record<string, string> | undefined),
          '@temporalio/workflow$': shimPath,
          'steward-real-temporal-workflow$': realWorkflowPath,
        },
      },
    }),
  });
  return bundle;
}

export interface ReplayedAnswers {
  results: FixtureAnswers[];
  unclaimed: string[];
}

export async function replayForAnswers(files: string[]): Promise<ReplayedAnswers> {
  const histories = files.map((file) => {
    const history = loadHistory(file);
    const runId = history.events?.[0]?.workflowExecutionStartedEventAttributes?.originalExecutionRunId;
    if (!runId) throw new Error(`${file} has no original run ID in its started event`);
    return { file, history, runId };
  });
  const fileOfRun = new Map<string, string>();
  for (const { file, runId } of histories) {
    const other = fileOfRun.get(runId);
    if (other) throw new Error(`${file} and ${other} share the run ID ${runId}, so their patched() answers cannot be told apart`);
    fileOfRun.set(runId, file);
  }
  const pending = new Map<string, Map<string, boolean[]>>();
  const sinks: InjectedSinks<PatchAnswerSinks> = {
    patchAnswers: {
      answer: {
        fn: (info, id, value) => {
          const answers = pending.get(info.runId) ?? new Map<string, boolean[]>();
          answers.set(id, [...(answers.get(id) ?? []), value]);
          pending.set(info.runId, answers);
        },
        callDuringReplay: true,
      },
    },
  };
  const results: FixtureAnswers[] = [];
  const replays = Worker.runReplayHistories(
    { workflowBundle: await patchedShimBundle(), sinks },
    histories.map(({ file, history }) => ({ history, workflowId: fixtureWorkflowId(file) })),
  );
  for await (const result of replays) {
    const file = fileOfRun.get(result.runId);
    if (!file) throw new Error(`a replay result names the run ID ${result.runId}, which no history holds`);
    results.push({ file, answers: pending.get(result.runId) ?? new Map(), error: result.error });
    pending.delete(result.runId);
  }
  const unclaimed = [...pending.keys()].map((runId) => `${fileOfRun.get(runId) ?? 'no history'} (run ${runId})`);
  return { results, unclaimed };
}
