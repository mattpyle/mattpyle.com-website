import Anthropic, { type ClientOptions } from '@anthropic-ai/sdk';
import type { Config } from './config.js';

export async function modelFor(config: Pick<Config, 'model' | 'anthropicApiKey'>, fetch?: ClientOptions['fetch']): Promise<string> {
  if (config.model !== null) return config.model;
  const client = new Anthropic({ apiKey: config.anthropicApiKey, fetch });
  // platform: the model list names the most recently released first.
  for await (const model of client.models.list({ limit: 100 })) {
    if (model.line === 'sonnet' && model.lifecycle === 'active') return model.id;
  }
  throw new Error('the model list names no active Sonnet');
}
