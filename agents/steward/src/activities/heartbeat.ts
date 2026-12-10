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
