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

export async function replayForAnswers(files: string[]): Promise<FixtureAnswers[]> {
  let calls: [string, boolean][] = [];
  const sinks: InjectedSinks<PatchAnswerSinks> = {
    patchAnswers: {
      answer: {
        fn: (_info, id, value) => {
          calls.push([id, value]);
        },
        callDuringReplay: true,
      },
    },
  };
  const results: FixtureAnswers[] = [];
  const replays = Worker.runReplayHistories(
    { workflowBundle: await patchedShimBundle(), sinks },
    files.map((file) => ({ history: loadHistory(file), workflowId: fixtureWorkflowId(file) })),
  );
  for await (const result of replays) {
    const answers = new Map<string, boolean[]>();
    for (const [id, value] of calls) answers.set(id, [...(answers.get(id) ?? []), value]);
    calls = [];
    results.push({ file: files[results.length], answers, error: result.error });
  }
  return results;
}
