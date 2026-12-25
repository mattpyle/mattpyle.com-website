import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach } from 'node:test';
import { Client } from '@temporalio/client';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import type { NativeConnectionPlugin, WorkerOptions, WorkerPlugin } from '@temporalio/worker';
import { onLaunchBesideSpare, sparesOn, withSpare } from './spare-server.js';
import { openEveryGate } from './until.js';

const testStackTrace = Error.prepareStackTrace;
let splitStackTrace: typeof Error.prepareStackTrace;

function keepTestStackTraces(): void {
  const workflowStackTrace = Error.prepareStackTrace;
  if (!testStackTrace || !workflowStackTrace) return;
  if (workflowStackTrace === testStackTrace || workflowStackTrace === splitStackTrace) return;
  splitStackTrace = (err, trace) => (err instanceof Error ? testStackTrace : workflowStackTrace)(err, trace);
  Error.prepareStackTrace = splitStackTrace;
}

const inProcessWorkflows: NativeConnectionPlugin & WorkerPlugin = {
  name: 'steward-in-process-workflows',
  configureWorker: (options) => ({ debugMode: true, isolateExecutionTimeout: '5s', ...options }) as WorkerOptions,
  runWorker: (worker, next) => {
    keepTestStackTraces();
    return next(worker);
  },
};

export const TEST_SERVER_DIR =
  process.env.STEWARD_TEST_SERVER_DIR ??
  path.join(
    process.env.LOCALAPPDATA ?? process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), '.cache'),
    'steward',
    'temporal-test-server',
  );

async function startTestEnv(): Promise<TestWorkflowEnvironment> {
  fs.mkdirSync(TEST_SERVER_DIR, { recursive: true });

  const env = await TestWorkflowEnvironment.createTimeSkipping({
    plugins: [inProcessWorkflows],
    server: {
      executable: { type: 'cached-download', downloadDir: TEST_SERVER_DIR, ttl: '365 days' },
    },
  });
  return Object.assign(env, { client: new Client({ connection: env.connection, namespace: env.namespace }) });
}

export const DEV_SERVER_DIR =
  process.env.STEWARD_DEV_SERVER_DIR ?? path.join(path.dirname(TEST_SERVER_DIR), 'temporal-dev-server');

function startLocalEnv(): Promise<TestWorkflowEnvironment> {
  fs.mkdirSync(DEV_SERVER_DIR, { recursive: true });
  return TestWorkflowEnvironment.createLocal({
    plugins: [inProcessWorkflows],
    server: {
      executable: { type: 'cached-download', downloadDir: DEV_SERVER_DIR, ttl: '365 days' },
    },
  });
}

function serverStarter(start: () => Promise<TestWorkflowEnvironment>): () => Promise<TestWorkflowEnvironment> {
  if (!sparesOn()) return start;
  const { next, stop, started } = withSpare(start);
  const stopWatching = onLaunchBesideSpare(started, (err) => {
    throw err;
  });
  after(async () => {
    stopWatching();
    await stop();
  });
  return next;
}

export const createTestEnv = serverStarter(startTestEnv);
export const createLocalEnv = serverStarter(startLocalEnv);

const PROBE_LIMIT_MS = 1_000;

export async function canStillSkipTime(env: TestWorkflowEnvironment): Promise<boolean> {
  const { executions } = await env.connection.workflowService.listOpenWorkflowExecutions({
    namespace: env.namespace,
    maximumPageSize: 1,
  });
  if (executions.length > 0) return false;

  return env.connection
    .withDeadline(Date.now() + PROBE_LIMIT_MS, () => env.sleep(5 * PROBE_LIMIT_MS))
    .then(
      () => true,
      () => false,
    );
}

export function useTestEnv(use: (env: TestWorkflowEnvironment) => void, { reuse = false } = {}): void {
  let env: TestWorkflowEnvironment | undefined;

  beforeEach(async () => {
    if (env && !(reuse && (await canStillSkipTime(env)))) {
      const spent = env;
      env = undefined;
      await spent.teardown();
    }
    env ??= await createTestEnv();
    use(env);
  }, { timeout: 120_000 });

  after(async () => {
    await env?.teardown();
  });
}

const skipping = new WeakSet<TestWorkflowEnvironment>();

export async function skipResult<T>(
  env: TestWorkflowEnvironment,
  run: { result(): Promise<T> } | Promise<{ result(): Promise<T> }>,
): Promise<T> {
  const { testService } = env.connection;
  if (!testService) throw new Error('This server is a real one and cannot skip time. Await the run with result().');
  const handle = await run;
  if (skipping.has(env)) throw new Error('This server is already skipping time for another run. Await one skipResult() at a time.');
  skipping.add(env);
  try {
    await testService.unlockTimeSkipping({});
    try {
      return await handle.result();
    } finally {
      await testService.lockTimeSkipping({});
    }
  } finally {
    skipping.delete(env);
  }
}

export const WORKER_BOUND_MS = 50_000;

export function bounded<T>(promise: Promise<T>, ms = WORKER_BOUND_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`The test's workflows did not finish within ${ms / 1000} s; the harness stopped its worker.`)),
      ms,
    );
  });
  return Promise.race([promise, deadline]).finally(() => {
    clearTimeout(timer);
    openEveryGate();
  });
}

export async function untilBetweenAttempts(
  handle: { describe(): Promise<{ raw: { pendingActivities?: PendingActivityLike[] | null } }>; workflowId: string },
  activityType: string,
  ms = 20_000,
): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    const pending = (await handle.describe()).raw.pendingActivities ?? [];
    const activity = pending.find((a) => a.activityType?.name === activityType);
    if (activity && (activity.attempt ?? 1) >= 2 && activity.lastFailure) return;
    if (Date.now() > deadline) throw new Error(`${handle.workflowId}'s ${activityType} never reached its retry backoff.`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

interface PendingActivityLike {
  activityType?: { name?: string | null } | null;
  attempt?: number | null;
  lastFailure?: unknown;
}
