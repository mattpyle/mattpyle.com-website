import { fileURLToPath } from 'node:url';
import { DefaultLogger, bundleWorkflowCode } from '@temporalio/worker';

export const BUNDLE_FILE_ENV = 'STEWARD_TEST_WORKFLOW_BUNDLE';

const workflowsPath = fileURLToPath(new URL('../src/workflows/index.ts', import.meta.url));

export async function compileWorkflows() {
  const { code } = await bundleWorkflowCode({ workflowsPath, logger: new DefaultLogger('WARN') });
  return { code };
}
