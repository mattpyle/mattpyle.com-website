import fs from 'node:fs/promises';
import type { WorkflowBundle } from '@temporalio/worker';
import { BUNDLE_FILE_ENV, compileWorkflows } from '../../scripts/test-workflow-bundle.mjs';

let bundle: Promise<WorkflowBundle> | undefined;

async function load(): Promise<WorkflowBundle> {
  const file = process.env[BUNDLE_FILE_ENV];
  return file ? { code: await fs.readFile(file, 'utf8') } : compileWorkflows();
}

export function workflowBundle(): Promise<WorkflowBundle> {
  bundle ??= load();
  return bundle;
}
