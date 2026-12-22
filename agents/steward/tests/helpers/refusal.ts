import { afterEach } from 'node:test';
import * as readiness from '../../src/lib/readiness.js';
import { untilTrue } from './until.js';

export const REFUSAL_WAIT_MS = 10_000;

const SHORT = { fallbackMs: 50, recheckMs: 50 };
const NEVER = new Promise<never>(() => undefined);
const enders = new Set<() => void>();

export function endEveryRefusal(): void {
  for (const end of enders) end();
  enders.clear();
}

afterEach(endEveryRefusal);

function endable(options: readiness.RefusalOptions): readiness.RefusalOptions {
  let ended = false;
  enders.add(() => (ended = true));
  return { ...SHORT, ...options, otherPollers: () => (ended ? NEVER : options.otherPollers()) };
}

export function holdRefusal(options: readiness.RefusalOptions): ReturnType<typeof readiness.holdRefusal> {
  return readiness.holdRefusal(endable(options));
}

export function serveOrRefuse<W extends readiness.PollingWorker>(
  input: readiness.ServeOrRefuse<W>,
): Promise<{ workers: W[]; refusedMs?: number }> {
  return readiness.serveOrRefuse({ ...input, refusal: endable(input.refusal) });
}

export async function untilServed<T>(result: Promise<T>): Promise<T> {
  let settled = false;
  const settle = () => (settled = true);
  result.then(settle, settle);
  await untilTrue(() => settled, 'the refusal end and serve', REFUSAL_WAIT_MS);
  return result;
}
