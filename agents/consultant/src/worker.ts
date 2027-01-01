import { fileURLToPath } from 'node:url';
import { AnthropicModel } from '@strands-agents/sdk/models/anthropic';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { AgentKitPlugin } from '@temporalio/agent-kit-worker';
import { StrandsPlugin } from '@temporalio/agent-kit-worker/ai-sdks/strands-agents';
import { kitObserverFactory } from '@temporalio/agent-kit-worker/ai-sdks/strands-agents';
import { createActivities } from './activities.js';
import { directAuditOn } from './direct-audit.js';
import { deepAuditsOn } from './direct-deep-audit.js';
import { modelChoice } from './model.js';
import { MODEL } from './names.js';
import { SHUTDOWN, readConfig, type Config } from './config.js';
import { catchUncaughtAndStrands, installRuntimeLogger, log } from './logging.js';
import { mcpSiteClient } from './site.js';
import { workflowSource } from './workflow-bundle.js';

export function claudeModel(config: Pick<Config, 'anthropicApiKey' | 'caps'>, modelId: () => string) {
  return () =>
    new AnthropicModel({
      modelId: modelId(),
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
  installRuntimeLogger();
  const { address, namespace, apiKey } = config.temporal;
  const tls = apiKey !== undefined;

  const connection = await NativeConnection.connect({ address, tls, apiKey });
  const clientConnection = await Connection.connect({ address, tls, apiKey });
  const client = new Client({ connection: clientConnection, namespace });

  const model = modelChoice(config);
  const workflows = workflowSource(process.env);
  const worker = await Worker.create({
    connection,
    namespace,
    taskQueue: config.taskQueue,
    ...SHUTDOWN,
    ...workflows,
    activities: createActivities({
      site: mcpSiteClient(config.mcpUrl),
      directAudit: directAuditOn(client),
      deepAudits: deepAuditsOn(client),
      caps: config.caps,
      client,
    }),
    interceptors: { activity: [model.interceptor] },
    plugins: [
      new StrandsPlugin({ models: { [MODEL]: claudeModel(config, model.current) }, observerFactory: kitObserverFactory }),
      new AgentKitPlugin(),
    ],
  });
  log('info', 'audit-consultant worker up', {
    namespace,
    queue: config.taskQueue,
    ...(config.model === null ? {} : { model: config.model }),
    maxOutputTokens: config.caps.maxOutputTokens,
    mcp: config.mcpUrl.origin,
    workflows: 'workflowBundle' in workflows ? 'prebuilt' : 'bundled at start',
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
