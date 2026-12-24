import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { ApplicationFailure } from '@temporalio/activity';
import type { z } from 'zod';
import { FIX_LOG_MODEL, MODEL, RUBRICS_DIR } from '../config.js';
import { log } from './logger.js';

// platform: thinking counts toward max_tokens.
export const REVIEW_MAX_TOKENS = 24_000;

export async function newestSonnet(client: Anthropic, signal?: AbortSignal): Promise<string> {
  // platform: the model list names the most recently released first.
  for await (const model of client.models.list({ limit: 100 }, { signal })) {
    if (model.line === 'sonnet' && model.lifecycle === 'active') return model.id;
  }
  throw ApplicationFailure.retryable('The model list names no active Sonnet.', 'ModelUnavailable');
}

export interface LoadedRubric {
  name: string;
  path: string;
  sha256: string;
  content: string;
}

export async function loadRubric(rubricName: string): Promise<LoadedRubric> {
  const abs = path.join(RUBRICS_DIR, `${rubricName}.md`);
  let content: string;
  try {
    content = await fs.readFile(abs, 'utf8');
  } catch {
    throw new Error(`No rubric named "${rubricName}" at ${abs}.`);
  }
  return {
    name: rubricName,
    path: path.posix.join('agents/steward/src/rubrics', `${rubricName}.md`),
    sha256: crypto.createHash('sha256').update(content).digest('hex'),
    content,
  };
}

export function withLineNumbers(text: string): string {
  const lines = text.split('\n');
  const width = String(lines.length).length;
  return lines.map((line, i) => `${String(i + 1).padStart(width, ' ')}| ${line}`).join('\n');
}

const FENCED_BLOCK = /```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n?```/g;

export function stripFences(raw: string): string {
  const trimmed = raw.trim();
  const blocks = [...trimmed.matchAll(FENCED_BLOCK)];
  if (blocks.length) return blocks[blocks.length - 1][1].trim();
  return trimmed;
}

export interface RubricReply {
  text: string;
  model: string;
}

export type RubricSend = (messages: Anthropic.MessageParam[], options?: { signal?: AbortSignal }) => Promise<RubricReply>;

export interface CallRubricOptions<T> {
  rubric: LoadedRubric;
  userContent: string;
  schema: z.ZodType<T>;
  send?: RubricSend;
  signal?: AbortSignal;
}

export interface CallRubricResult<T> {
  data: T;
  model: string;
  attempts: number;
  usage?: { inputTokens: number; outputTokens: number };
}

export async function callRubric<T>(options: CallRubricOptions<T>): Promise<CallRubricResult<T>> {
  const send = options.send ?? defaultSend(options.rubric.content);

  const messages: Anthropic.MessageParam[] = [
    { role: 'user', content: options.userContent },
  ];

  let lastError = '';
  let usage: CallRubricResult<T>['usage'];

  for (let attempt = 1; attempt <= 2; attempt++) {
    const { text: raw, model } = await send(messages, { signal: options.signal });
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(stripFences(raw));
    } catch (err) {
      lastError = `response was not valid JSON: ${err instanceof Error ? err.message : String(err)}`;
      if (attempt === 2) break;
      messages.push({ role: 'assistant', content: raw });
      messages.push({
        role: 'user',
        content: `Your previous response failed validation: ${lastError}. Respond with ONLY the JSON object described in your instructions — no prose, no markdown fences.`,
      });
      log.warn({ rubric: options.rubric.name, attempt, error: lastError }, 'llm response invalid, retrying');
      continue;
    }

    const result = options.schema.safeParse(parsedJson);
    if (result.success) {
      return { data: result.data, model, attempts: attempt, usage };
    }

    lastError = result.error.issues
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    if (attempt === 2) break;
    messages.push({ role: 'assistant', content: raw });
    messages.push({
      role: 'user',
      content: `Your previous response failed validation: ${lastError}. Respond with ONLY the corrected JSON object — no prose, no markdown fences.`,
    });
    log.warn({ rubric: options.rubric.name, attempt, error: lastError }, 'llm response invalid, retrying');
  }

  throw new Error(
    `The ${options.rubric.name} rubric returned an invalid response twice. Last validation error: ${lastError}`,
  );
}

export const FIX_LOG_TIMEOUT_MS = 240_000;
export const FIX_LOG_MAX_TOKENS = 8000;

export interface FixLogReply {
  text: string;
  usage: { inputTokens: number; outputTokens: number };
}

export type FixLogSend = (
  system: string,
  messages: Anthropic.MessageParam[],
  options?: { signal?: AbortSignal },
) => Promise<FixLogReply>;

export function fixLogSend(override: string | null = FIX_LOG_MODEL): FixLogSend {
  return async (system, messages, options = {}) => {
    if (!process.env.ANTHROPIC_API_KEY) {
      throw ApplicationFailure.nonRetryable(
        'ANTHROPIC_API_KEY is not set. Drafting a fix log entry needs it.',
        'ModelKeyMissing',
      );
    }
    const client = new Anthropic({ maxRetries: 0, timeout: FIX_LOG_TIMEOUT_MS });
    let response: Anthropic.Message;
    try {
      const model = override ?? (await newestSonnet(client, options.signal));
      response = await client.messages.create(
        {
          model,
          max_tokens: FIX_LOG_MAX_TOKENS,
          system,
          messages,
        },
        { signal: options.signal },
      );
    } catch (err) {
      throw abortReasonOr(err, options.signal);
    }
    const usage = { inputTokens: response.usage.input_tokens, outputTokens: response.usage.output_tokens };
    log.info({ model: response.model, ...usage, stopReason: response.stop_reason }, 'fix log model call complete');
    if (response.stop_reason === 'max_tokens') {
      throw ApplicationFailure.nonRetryable(
        `The model hit max_tokens (${FIX_LOG_MAX_TOKENS}) while drafting a fix log entry.`,
        'ModelTruncated',
      );
    }
    const text = response.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('');
    return { text, usage };
  };
}

const PERMANENT_MODEL_STATUSES = new Set([400, 401, 403, 404, 413, 422]);

export function classifyModelError(err: unknown): unknown {
  if (err instanceof Anthropic.APIUserAbortError) return err;
  if (err instanceof Anthropic.APIError && typeof err.status === 'number' && PERMANENT_MODEL_STATUSES.has(err.status)) {
    return ApplicationFailure.nonRetryable(`The model refused the request (${err.status}): ${err.message}`, 'ModelRequestRefused', {
      status: err.status,
    });
  }
  if (err instanceof Anthropic.APIError) {
    return ApplicationFailure.retryable(`The model call failed (${err.status ?? 'no status'}): ${err.message}`, 'ModelUnavailable', {
      status: err.status ?? null,
    });
  }
  return err;
}

function abortReasonOr(err: unknown, signal: AbortSignal | undefined): unknown {
  if (signal?.aborted) return signal.reason;
  return classifyModelError(err);
}

function defaultSend(system: string): RubricSend {
  return async (messages, options = {}) => {
    if (!process.env.ANTHROPIC_API_KEY) {
      throw ApplicationFailure.nonRetryable(
        'ANTHROPIC_API_KEY is not set. The editorial pass needs it; set it in agents/steward/.env.',
        'ModelKeyMissing',
      );
    }
    const client = new Anthropic({ maxRetries: 0 });
    let response: Anthropic.Message;
    try {
      const model = MODEL ?? (await newestSonnet(client, options.signal));
      response = await client.messages
        .stream(
          {
            model,
            max_tokens: REVIEW_MAX_TOKENS,
            system,
            messages,
          },
          { signal: options.signal },
        )
        .finalMessage();
    } catch (err) {
      throw abortReasonOr(err, options.signal);
    }

    log.info(
      {
        model: response.model,
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
        stopReason: response.stop_reason,
      },
      'llm call complete',
    );

    if (response.stop_reason === 'refusal') {
      throw ApplicationFailure.nonRetryable(
        `The model refused the review request (stop_reason "refusal", category: ${response.stop_details?.category ?? 'none given'}).`,
        'ModelRefused',
      );
    }

    if (response.stop_reason === 'max_tokens') {
      throw ApplicationFailure.nonRetryable(
        `The model hit max_tokens (${REVIEW_MAX_TOKENS}) and the JSON is truncated. Raise REVIEW_MAX_TOKENS or shorten the post.`,
        'ModelTruncated',
      );
    }

    const text = response.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('');
    return { text, model: response.model };
  };
}
