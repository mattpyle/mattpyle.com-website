import { fileURLToPath } from 'node:url';
import { bundleWorkflowCode, Worker, type WorkflowBundleWithSourceMap } from '@temporalio/worker';
import { patchedAnswerSinks, reportPatchedAnswers } from '../../src/lib/patch-use.js';
import { loadHistory } from '../../scripts/fixture-table.js';
import { fixtureWorkflowId } from './fixture-workflow-ids.js';

const workflowsPath = fileURLToPath(new URL('../../src/workflows/index.ts', import.meta.url));

export interface FixtureAnswers {
  file: string;
  answers: Map<string, boolean[]>;
  error?: Error;
}

let bundle: Promise<WorkflowBundleWithSourceMap> | undefined;

export function patchedShimBundle(): Promise<WorkflowBundleWithSourceMap> {
  bundle ??= bundleWorkflowCode({ workflowsPath, webpackConfigHook: reportPatchedAnswers });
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
  const sinks = patchedAnswerSinks((runId, id, value) => {
    const answers = pending.get(runId) ?? new Map<string, boolean[]>();
    answers.set(id, [...(answers.get(id) ?? []), value]);
    pending.set(runId, answers);
  });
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
