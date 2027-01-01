import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { AgentKitPlugin } from '@temporalio/agent-kit-worker';
import { StrandsPlugin } from '@temporalio/agent-kit-worker/ai-sdks/strands-agents';
import { kitObserverFactory } from '@temporalio/agent-kit-worker/ai-sdks/strands-agents';
import { createActivities, type ConsultantActivities } from '../../src/activities.js';
import { DEFAULT_CAPS, type Caps } from '../../src/caps.js';
import { SHUTDOWN } from '../../src/config.js';
import { modelChoice } from '../../src/model.js';
import { MODEL } from '../../src/names.js';
import { bundlerOptions } from '../../src/sdk-compat.js';
import { workflowsPath } from '../../src/workflow-bundle.js';
import { Script, ScriptedModel } from './scripted-model.js';
import { StubSite } from './reports.js';

export const DEV_SERVER_DIR =
  process.env.CONSULTANT_DEV_SERVER_DIR ?? path.join(os.homedir(), '.cache', 'steward', 'temporal-dev-server');

export const TASK_QUEUE = 'consultant-test';

export interface Harness {
  env: TestWorkflowEnvironment;
  script: Script;
  site: StubSite;
  caps: Caps;
  activities: ConsultantActivities;
  reset(caps?: Partial<Caps>): void;
  poll(taskQueue: string): Promise<() => Promise<void>>;
  stop(): Promise<void>;
}

export async function startHarness(): Promise<Harness> {
  fs.mkdirSync(DEV_SERVER_DIR, { recursive: true });
  const env = await TestWorkflowEnvironment.createLocal({
    server: { executable: { type: 'cached-download', downloadDir: DEV_SERVER_DIR, ttl: '365 days' } },
  });
  const script = new Script();
  const harness = {
    env,
    script,
    site: new StubSite(),
    caps: { ...DEFAULT_CAPS },
  } as Harness;

  const build = () =>
    createActivities({
      site: harness.site,
      directAudit: (origin) => harness.site.directAudit(origin),
      deepAudits: {
        start: (origin, key) => harness.site.startDeep(origin, key),
        finish: (id) => harness.site.finishDeep(id),
      },
      caps: harness.caps,
      client: env.client,
    });
  harness.activities = build();
  const indirect = Object.fromEntries(
    Object.keys(harness.activities).map((name) => [
      name,
      (...args: unknown[]) => (harness.activities as Record<string, (...a: unknown[]) => unknown>)[name]!(...args),
    ]),
  );
  harness.reset = (caps = {}) => {
    harness.site = new StubSite();
    harness.caps = { ...DEFAULT_CAPS, ...caps };
    harness.activities = build();
    script.set([]);
  };

  harness.poll = async (taskQueue) => {
    const worker = await Worker.create({
      connection: env.nativeConnection,
      namespace: env.namespace ?? 'default',
      taskQueue,
      ...SHUTDOWN,
      workflowsPath,
      bundlerOptions,
      activities: indirect,
      interceptors: { activity: [modelChoice({ model: 'scripted', anthropicApiKey: 'unused' }).interceptor] },
      plugins: [
        new StrandsPlugin({ models: { [MODEL]: () => new ScriptedModel(script) }, observerFactory: kitObserverFactory }),
        new AgentKitPlugin(),
      ],
    });
    const running = worker.run();
    return async () => {
      worker.shutdown();
      await running;
    };
  };
  const stopPolling = await harness.poll(TASK_QUEUE);
  harness.stop = async () => {
    await stopPolling();
    await env.teardown();
  };
  return harness;
}

export function caller(answer = 'example.com', approve = true) {
  return { answer: () => answer, approve: () => approve };
}

let counter = 0;
export function workflowId(name: string): string {
  counter += 1;
  return `consultant-test-${name}-${process.pid}-${counter}`;
}
