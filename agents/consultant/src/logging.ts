import { format } from 'node:util';
import { configureLogging } from '@strands-agents/sdk';
import { DefaultLogger, Runtime, type LogEntry } from '@temporalio/worker';

export type Level = 'debug' | 'info' | 'warn' | 'error';

const SECRET_VARS = ['TEMPORAL_API_KEY', 'ANTHROPIC_API_KEY'];

const LEVELS: Record<LogEntry['level'], Level> = {
  TRACE: 'debug',
  DEBUG: 'debug',
  INFO: 'info',
  WARN: 'warn',
  ERROR: 'error',
};

export function logLine(level: Level, message: string, meta: object = {}, env = process.env): string {
  const secrets = SECRET_VARS.map((name) => env[name]?.trim()).filter((v): v is string => Boolean(v));
  const safe = (_key: string, value: unknown): unknown => {
    if (typeof value === 'string') return secrets.reduce((text, secret) => text.replaceAll(secret, '[redacted]'), value);
    if (typeof value === 'bigint') return String(value);
    if (value instanceof Error) {
      return { name: value.name, message: value.message, stack: value.stack, cause: value.cause };
    }
    return value;
  };
  try {
    return `${JSON.stringify(Object.assign({ level, message }, meta, { level, message }), safe)}\n`;
  } catch {
    return `${JSON.stringify({ level, message, meta: 'not serialisable' }, safe)}\n`;
  }
}

export function log(level: Level, message: string, meta?: object): void {
  process.stdout.write(logLine(level, message, meta));
}

function exitOnUncaught(error: unknown): void {
  process.stdout.write(logLine('error', 'uncaught error', { error }), () => process.exit(1));
}

export function catchUncaughtAndStrands(): void {
  process.on('uncaughtException', exitOnUncaught);
  configureLogging({
    debug: () => {},
    info: () => {},
    warn: (...args: unknown[]) => log('warn', format(...args), { sdkComponent: 'strands' }),
    error: (...args: unknown[]) => log('error', format(...args), { sdkComponent: 'strands' }),
  });
}

export function installRuntimeLogger(): void {
  // platform: with log forwarding on, the Runtime keeps the process alive until a connection or worker has shut it down.
  Runtime.install({
    logger: new DefaultLogger('INFO', (entry) => log(LEVELS[entry.level], entry.message, entry.meta)),
    telemetryOptions: { logging: { filter: { core: 'WARN', other: 'WARN' }, forward: {} } },
  });
}
