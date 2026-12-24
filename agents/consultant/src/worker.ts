import { fileURLToPath } from 'node:url';
import { AnthropicModel } from '@strands-agents/sdk/models/anthropic';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { AgentKitPlugin } from '@temporalio/agent-kit-worker';
import { StrandsPlugin } from '@temporalio/agent-kit-worker/ai-sdks/strands-agents';
import { kitObserverFactory } from '@temporalio/agent-kit-worker/ai-sdks/strands-agents';
import { createActivities } from './activities.js';
import { modelFor } from './model.js';
import { MODEL } from './names.js';
import { readConfig, type Config } from './config.js';
import { catchUncaughtAndStrands, installRuntimeLogger, log } from './logging.js';
import { bundlerOptions } from './sdk-compat.js';
import { mcpSiteClient } from './site.js';

export const workflowsPath = fileURLToPath(new URL('./agent.ts', import.meta.url));

export function claudeModel(config: Pick<Config, 'anthropicApiKey' | 'caps'> & { model: string }) {
  return () =>
    new AnthropicModel({
      modelId: config.model,
      apiKey: config.anthropicApiKey,
      maxTokens: config.caps.maxOutputTokens,
      cacheConfig: { strategy: 'anthropic' },
    });
}

async function main(): Promise<number> {
  catchUncaughtAndStrands();
  const result = readConfig(process.env);
  if (!result.ok) {
    log('error', 'audit-consultant worker not started', { problems: result.problems });
    return 1;
  }
  const config = result.config;
  let model: string;
  try {
    model = await modelFor(config);
  } catch (err) {
    log('error', 'audit-consultant worker not started', { problems: [`the model lookup failed: ${err instanceof Error ? err.message : String(err)}`] });
    return 1;
  }
  installRuntimeLogger();
  const { address, namespace, apiKey } = config.temporal;
  const tls = apiKey !== undefined;

  const connection = await NativeConnection.connect({ address, tls, apiKey });
  const clientConnection = await Connection.connect({ address, tls, apiKey });
  const client = new Client({ connection: clientConnection, namespace });

  const worker = await Worker.create({
    connection,
    namespace,
    taskQueue: config.taskQueue,
    workflowsPath,
    bundlerOptions,
    activities: createActivities({ site: mcpSiteClient(config.mcpUrl), caps: config.caps, client }),
    plugins: [
      new StrandsPlugin({ models: { [MODEL]: claudeModel({ ...config, model }) }, observerFactory: kitObserverFactory }),
      new AgentKitPlugin(),
    ],
  });
  log('info', 'audit-consultant worker up', {
    namespace,
    queue: config.taskQueue,
    model,
    mcp: config.mcpUrl.origin,
    pid: process.pid,
  });
  await worker.run();
  await clientConnection.close();
  await connection.close();
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main();
}
