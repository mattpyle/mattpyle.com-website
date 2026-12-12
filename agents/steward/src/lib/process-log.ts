import fs from 'node:fs/promises';
import pino, { type Logger } from 'pino';

const sync = pino({ level: process.env.STEWARD_LOG_LEVEL ?? 'info' }, pino.destination({ dest: 1, sync: true }));

export const MEMORY_EVENTS_FILE = '/sys/fs/cgroup/memory.events';

export async function readOomKillCount(file: string = MEMORY_EVENTS_FILE): Promise<number | null> {
  const text = await fs.readFile(file, 'utf8').catch(() => null);
  const match = text?.match(/^oom_kill (\d+)$/m);
  return match ? Number(match[1]) : null;
}

function describeError(err: unknown): { name?: string; message: string; stack?: string } {
  return err instanceof Error ? { name: err.name, message: err.message, stack: err.stack } : { message: String(err) };
}

export function logProcessEnds(sink: Pick<Logger, 'info' | 'error'> = sync): void {
  process.on('exit', (exitCode) => sink.info({ exitCode }, 'worker process exit'));
  process.on('uncaughtExceptionMonitor', (err, origin) => sink.error({ origin, error: describeError(err) }, 'uncaught exception'));
}
