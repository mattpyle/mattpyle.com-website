import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { bundleWorkflowCode, DefaultLogger, Worker, type WorkflowBundleOption } from '@temporalio/worker';
import { AgentKitPlugin } from '@temporalio/agent-kit-worker';
import { StrandsPlugin } from '@temporalio/agent-kit-worker/ai-sdks/strands-agents';
import { bundlerOptions } from './sdk-compat.js';

export const BUNDLE_ENV = 'CONSULTANT_WORKFLOW_BUNDLE';
export const workflowsPath = fileURLToPath(new URL('./agent.ts', import.meta.url));

type WorkflowSource =
  | { workflowBundle: WorkflowBundleOption }
  | { workflowsPath: string; bundlerOptions: typeof bundlerOptions };

export function workflowSource(env: Record<string, string | undefined>): WorkflowSource {
  const codePath = env[BUNDLE_ENV]?.trim();
  return codePath ? { workflowBundle: { codePath } } : { workflowsPath, bundlerOptions };
}

const plugins = () => [new StrandsPlugin(), new AgentKitPlugin()];

export async function buildWorkflowBundle(): Promise<string> {
  const { code } = await bundleWorkflowCode({
    workflowsPath,
    ...bundlerOptions,
    plugins: plugins(),
    logger: new DefaultLogger('WARN'),
  });
  return code;
}

export async function replay(source: WorkflowSource, historyFile: string, workflowId: string): Promise<void> {
  const history: unknown = JSON.parse(await fs.readFile(historyFile, 'utf8'));
  await Worker.runReplayHistory({ ...source, plugins: plugins() }, history, workflowId);
}
