import pino from 'pino';

const level = process.env.STEWARD_LOG_LEVEL ?? 'info';

export const log = pino(
  process.stdout.isTTY
    ? { level, transport: { target: 'pino-pretty', options: { colorize: true } } }
    : { level },
);

export async function timed<T>(
  name: string,
  fn: () => Promise<T>,
): Promise<{ result: T; startedAt: string; durationMs: number }> {
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  log.info({ activity: name }, 'activity start');
  try {
    const result = await fn();
    const durationMs = Date.now() - t0;
    log.info({ activity: name, durationMs }, 'activity end');
    return { result, startedAt, durationMs };
  } catch (err) {
    log.error({ activity: name, durationMs: Date.now() - t0, err }, 'activity failed');
    throw err;
  }
}
