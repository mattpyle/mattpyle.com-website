import { Context } from '@temporalio/activity';

export const HEARTBEAT_MS = 5_000;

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
