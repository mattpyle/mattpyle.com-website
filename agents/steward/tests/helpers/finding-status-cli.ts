import { beforeEach, afterEach } from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { Client } from '@temporalio/client';
import { Worker } from '@temporalio/worker';
import { bounded, createLocalEnv } from './test-env.js';
import { thisFileLaunchesProcesses } from './spare-server.js';
import type { StubInput } from './finding-status-stub.js';

thisFileLaunchesProcesses();

export const exec = promisify(execFile);
export const STEWARD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const CLI = path.join(STEWARD, 'src', 'cli.ts');
const workflowsPath = fileURLToPath(new URL('../helpers/finding-status-stub.ts', import.meta.url));
export const SITE = 'mattpyle-com';
const QUEUE = 'status-stub';

export let env: TestWorkflowEnvironment;
let client: Client;

export function useServer(): void {
  beforeEach(async () => {
    env = await createLocalEnv();
    client = new Client({ connection: env.connection, namespace: env.namespace });
  }, { timeout: 120_000 });

  afterEach(async () => {
    await env?.teardown();
  });
}

export async function status(key: string): Promise<string[]> {
  const { stdout } = await exec(process.execPath, ['--import', 'tsx', CLI, 'finding', 'status', key], {
    cwd: STEWARD,
    env: { ...process.env, TEMPORAL_ADDRESS: env.address, TEMPORAL_NAMESPACE: env.namespace ?? 'default', TEMPORAL_API_KEY: '' },
  });
  return stdout.split('\n').map((l) => l.trimEnd()).filter(Boolean);
}

export async function start(key: string, input: StubInput) {
  return await client.workflow.start('findingWorkflow', {
    taskQueue: QUEUE,
    workflowId: `finding/${SITE}/${key}`,
    args: [input],
  });
}

export async function withWorker<T>(fn: () => Promise<T>): Promise<T> {
  const worker = await Worker.create({
    connection: env.nativeConnection,
    namespace: env.namespace,
    workflowsPath,
    taskQueue: QUEUE,
    bundlerOptions: {},
  });
  return await worker.runUntil(bounded(fn()));
}
