import Anthropic, { type ClientOptions } from '@anthropic-ai/sdk';
import type { ActivityInterceptorsFactory } from '@temporalio/worker';
import type { Config } from './config.js';
import { log } from './logging.js';

type ModelConfig = Pick<Config, 'model' | 'anthropicApiKey'>;

const LOOKUP_TIMEOUT_MS = 10_000;

const MODEL_ACTIVITIES = new Set(['strandsGetModelConfig', 'invokeModel', 'invokeModelStreaming']);

export async function modelFor(config: ModelConfig, fetch?: ClientOptions['fetch']): Promise<string> {
  if (config.model !== null) return config.model;
  // platform: the lookup runs outside the kit's heartbeat, so it has a short timeout and Temporal does the retrying.
  const client = new Anthropic({ apiKey: config.anthropicApiKey, fetch, maxRetries: 0, timeout: LOOKUP_TIMEOUT_MS });
  // platform: the model list names the most recently released first.
  for await (const model of client.models.list({ limit: 100 })) {
    if (model.line === 'sonnet' && model.lifecycle === 'active') return model.id;
  }
  throw new Error('the model list names no active Sonnet');
}

export function modelChoice(config: ModelConfig, fetch?: ClientOptions['fetch']) {
  let chosen = config.model;
  let lookup: Promise<void> | undefined;

  const find = async () => {
    try {
      chosen = await modelFor(config, fetch);
      log('info', 'audit-consultant model chosen', { model: chosen });
    } catch (error) {
      log('error', 'the model lookup failed', { type: (error as Error).constructor.name, error });
      throw error;
    } finally {
      lookup = undefined;
    }
  };

  const interceptor: ActivityInterceptorsFactory = (context) => ({
    inbound: {
      async execute(input, next) {
        if (chosen === null && MODEL_ACTIVITIES.has(context.info.activityType)) {
          await (lookup ??= find());
          // platform: the kit's first heartbeat comes half a heartbeat timeout after this, which the lookup alone can use up.
          context.heartbeat();
        }
        return next(input);
      },
    },
  });

  return {
    interceptor,
    current(): string {
      if (chosen === null) throw new Error('no model has been chosen');
      return chosen;
    },
  };
}
