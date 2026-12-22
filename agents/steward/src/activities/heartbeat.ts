import { Context } from '@temporalio/activity';
import { HEARTBEAT_MS } from '../lib/agent-audit/deep-contract.js';

export { HEARTBEAT_MS };

export async function withHeartbeat<T>(what: string, run: () => Promise<T>): Promise<T> {
  const ctx = Context.current();
  const beat = () => ctx.heartbeat(what);
  const pump = setInterval(beat, HEARTBEAT_MS);
  try {
    beat();
    return await run();
  } finally {
    clearInterval(pump);
  }
}

export function currentActivityContext(): Context | undefined {
  try {
    return Context.current();
  } catch {
    return undefined;
  }
}

export async function withOptionalHeartbeat<T>(
  what: string,
  run: (ctx: Context | undefined) => Promise<T>,
  everyMs: number = HEARTBEAT_MS,
): Promise<T> {
  const ctx = currentActivityContext();
  if (!ctx) return run(undefined);
  const beat = () => ctx.heartbeat(what);
  const pump = setInterval(beat, everyMs);
  try {
    beat();
    return await run(ctx);
  } finally {
    clearInterval(pump);
  }
}
