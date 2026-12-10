import { ApplicationFailure, ensureApplicationFailure } from '@temporalio/common';

export const FAILURE_MESSAGE_BYTES = 1_200;
export const FAILURE_STACK_BYTES = 400;
export const FAILURE_TYPE_BYTES = 64;
const ELLIPSIS = '…';

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

export function clipBytes(text: string, max: number): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= max) return text;
  let end = Math.max(0, max - utf8Bytes(ELLIPSIS));
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return `${bytes.subarray(0, end).toString('utf8')}${ELLIPSIS}`;
}

export interface FailureLink {
  type: string | null;
  message: string;
}

export function failureChain(err: unknown): FailureLink[] {
  const chain: FailureLink[] = [];
  const seen = new Set<unknown>();
  for (let at: unknown = err; at !== undefined && at !== null && !seen.has(at); at = (at as { cause?: unknown }).cause) {
    seen.add(at);
    if (at instanceof ApplicationFailure) chain.push({ type: at.type ?? null, message: at.message });
    else if (at instanceof Error) chain.push({ type: at.constructor?.name ?? at.name, message: at.message });
    else chain.push({ type: null, message: String(at) });
    if (typeof at !== 'object') break;
  }
  return chain;
}

function framesOf(stack: string | undefined): string {
  const frames = (stack ?? '').split(/\r?\n/).filter((line) => /^\s+at /.test(line));
  return clipBytes(frames.join('\n'), FAILURE_STACK_BYTES);
}

export function boundFailure(err: unknown): ApplicationFailure {
  const full = ensureApplicationFailure(err);
  const bounded = ApplicationFailure.create({
    type: full.type ? clipBytes(full.type, FAILURE_TYPE_BYTES) : undefined,
    message: clipBytes(full.message, FAILURE_MESSAGE_BYTES),
    nonRetryable: full.nonRetryable === true,
    ...(full.nextRetryDelay !== undefined && full.nextRetryDelay !== null ? { nextRetryDelay: full.nextRetryDelay } : {}),
    ...(full.category !== undefined && full.category !== null ? { category: full.category } : {}),
  });
  bounded.stack = framesOf(full.stack);
  return bounded;
}
