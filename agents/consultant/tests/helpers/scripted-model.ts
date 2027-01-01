import { setTimeout as sleep } from 'node:timers/promises';
import { Model, type BaseModelConfig, type Message, type ModelStreamEvent, type StreamOptions } from '@strands-agents/sdk';

export type Step =
  | { text: string; usage?: Usage; stopReason?: string; delayMs?: number }
  | { tool: string; input: Record<string, unknown>; usage?: Usage; delayMs?: number }
  | { tools: { tool: string; input: Record<string, unknown> }[]; usage?: Usage; delayMs?: number }
  | { throws: Error; usage?: Usage; delayMs?: number };

type Usage = { inputTokens: number; outputTokens: number; totalTokens?: number; cacheReadInputTokens?: number };

export class Script {
  steps: Step[] = [];
  seen: string[] = [];
  calls = 0;

  set(steps: Step[]): void {
    this.steps = [...steps];
    this.seen = [];
    this.calls = 0;
  }
}

let toolUseCounter = 0;

export class ScriptedModel extends Model<BaseModelConfig> {
  #config: BaseModelConfig = { modelId: 'scripted' };

  constructor(private readonly script: Script) {
    super();
  }

  updateConfig(config: BaseModelConfig): void {
    this.#config = { ...this.#config, ...config };
  }

  getConfig(): BaseModelConfig {
    return this.#config;
  }

  async *stream(messages: Message[], options?: StreamOptions): AsyncIterable<ModelStreamEvent> {
    this.script.calls += 1;
    this.script.seen.push(JSON.stringify(messages));
    const step = this.script.steps.shift() ?? { text: 'Script exhausted.' };
    const usage = step.usage ?? { inputTokens: 100, outputTokens: 20 };
    if (step.delayMs) await sleep(step.delayMs, undefined, options?.cancelSignal ? { signal: options.cancelSignal } : {});
    if ('throws' in step) throw step.throws;
    yield { type: 'modelMessageStartEvent', role: 'assistant' } as ModelStreamEvent;
    if ('tool' in step || 'tools' in step) {
      for (const { tool, input } of 'tools' in step ? step.tools : [step]) {
        toolUseCounter += 1;
        yield {
          type: 'modelContentBlockStartEvent',
          start: { type: 'toolUseStart', name: tool, toolUseId: `tooluse_${toolUseCounter}` },
        } as ModelStreamEvent;
        yield {
          type: 'modelContentBlockDeltaEvent',
          delta: { type: 'toolUseInputDelta', input: JSON.stringify(input) },
        } as ModelStreamEvent;
        yield { type: 'modelContentBlockStopEvent' } as ModelStreamEvent;
      }
      yield { type: 'modelMessageStopEvent', stopReason: 'toolUse' } as ModelStreamEvent;
    } else {
      yield { type: 'modelContentBlockStartEvent' } as ModelStreamEvent;
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: step.text } } as ModelStreamEvent;
      yield { type: 'modelContentBlockStopEvent' } as ModelStreamEvent;
      yield { type: 'modelMessageStopEvent', stopReason: step.stopReason ?? 'endTurn' } as ModelStreamEvent;
    }
    yield {
      type: 'modelMetadataEvent',
      usage: { totalTokens: usage.inputTokens + usage.outputTokens, ...usage },
    } as ModelStreamEvent;
  }
}
