import { DefaultLogger, Runtime, type LogEntry, type LogLevel, type RuntimeOptions } from '@temporalio/worker';
import type { Logger } from 'pino';
import { log } from './logger.js';

const METHOD: Record<LogLevel, 'trace' | 'debug' | 'info' | 'warn' | 'error'> = {
  TRACE: 'trace',
  DEBUG: 'debug',
  INFO: 'info',
  WARN: 'warn',
  ERROR: 'error',
};

export function bridgeLogEntry(entry: LogEntry, sink: Pick<Logger, 'trace' | 'debug' | 'info' | 'warn' | 'error'> = log): void {
  sink[METHOD[entry.level]]({ ...entry.meta }, entry.message);
}

export function temporalLogger(sink?: Parameters<typeof bridgeLogEntry>[1]): DefaultLogger {
  return new DefaultLogger('INFO', (entry) => bridgeLogEntry(entry, sink));
}

export type WorkerKind = 'hosted' | 'public' | 'local';

const METRICS_URL_VAR = 'STEWARD_METRICS_OTLP_URL';
const METRICS_USER_VAR = 'STEWARD_METRICS_OTLP_USER';
const METRICS_TOKEN_VAR = 'STEWARD_METRICS_OTLP_TOKEN';
const METRICS_PATH_END = '/v1/metrics';

type TelemetryMetrics = NonNullable<NonNullable<RuntimeOptions['telemetryOptions']>['metrics']>;

export function sdkMetricsOptions(
  env: Record<string, string | undefined>,
  worker: WorkerKind,
): TelemetryMetrics | undefined {
  const url = env[METRICS_URL_VAR] ?? '';
  const user = env[METRICS_USER_VAR] ?? '';
  const token = env[METRICS_TOKEN_VAR] ?? '';
  if (!url || !user || !token) return undefined;

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${METRICS_URL_VAR} is not a URL; it must end ${METRICS_PATH_END}, such as ${EXAMPLE_URL}`);
  }
  if (parsed.protocol !== 'https:' || !parsed.pathname.endsWith(METRICS_PATH_END)) {
    throw new Error(
      `${METRICS_URL_VAR} must be an https URL that ends ${METRICS_PATH_END}, such as ${EXAMPLE_URL} ` +
        `(host given: ${parsed.host})`,
    );
  }

  return {
    globalTags: { worker },
    otel: {
      url,
      http: true,
      headers: { authorization: `Basic ${Buffer.from(`${user}:${token}`).toString('base64')}` },
      metricsExportInterval: '60s',
      useSecondsForDurations: true,
      temporality: 'cumulative',
    },
  };
}

const EXAMPLE_URL = 'https://otlp-gateway-<region>.grafana.net/otlp/v1/metrics';

export function sdkMetricsState(env: Record<string, string | undefined>): string {
  if (!env[METRICS_URL_VAR] || !env[METRICS_USER_VAR] || !env[METRICS_TOKEN_VAR]) return 'OFF';
  return env.OTEL_EXPORTER_OTLP_ENDPOINT
    ? 'configured (OTEL_EXPORTER_OTLP_ENDPOINT overrides the URL)'
    : 'configured';
}

export type ProcessMeter = Pick<Runtime['metricMeter'], 'createGauge' | 'createCounter' | 'withTags'>;

export interface ProcessReading {
  rssBytes: number;
  heapUsedBytes: number;
  cpuUserMicros: number;
  cpuSystemMicros: number;
}

export interface ProcessSample {
  rssBytes: number;
  heapUsedBytes: number;
  cpuUserMs: number;
  cpuSystemMs: number;
  carry: { userMicros: number; systemMicros: number };
}

export function readProcess(): ProcessReading {
  const mem = process.memoryUsage();
  const cpu = process.cpuUsage();
  return { rssBytes: mem.rss, heapUsedBytes: mem.heapUsed, cpuUserMicros: cpu.user, cpuSystemMicros: cpu.system };
}

export function sampleProcess(
  now: ProcessReading,
  prev: ProcessReading | undefined,
  carry: ProcessSample['carry'] = { userMicros: 0, systemMicros: 0 },
): ProcessSample {
  const user = Math.max(0, now.cpuUserMicros - (prev?.cpuUserMicros ?? 0)) + carry.userMicros;
  const system = Math.max(0, now.cpuSystemMicros - (prev?.cpuSystemMicros ?? 0)) + carry.systemMicros;
  return {
    rssBytes: now.rssBytes,
    heapUsedBytes: now.heapUsedBytes,
    cpuUserMs: Math.floor(user / 1000),
    cpuSystemMs: Math.floor(system / 1000),
    carry: { userMicros: user % 1000, systemMicros: system % 1000 },
  };
}

const PROCESS_METRICS_INTERVAL_MS = 60_000;

let processMetricsStop: (() => void) | undefined;

export function startProcessMetrics(
  meter: ProcessMeter,
  worker: WorkerKind,
  read: () => ProcessReading = readProcess,
  sink: Pick<Logger, 'warn'> = log,
): () => void {
  if (processMetricsStop) return processMetricsStop;

  let rss: ReturnType<ProcessMeter['createGauge']>;
  let heap: ReturnType<ProcessMeter['createGauge']>;
  let cpu: ReturnType<ProcessMeter['createCounter']>;
  try {
    const tagged = meter.withTags({ worker_kind: worker });
    rss = tagged.createGauge('steward_process_resident_memory', 'int', 'bytes', 'Resident set size of the worker process');
    heap = tagged.createGauge('steward_process_heap_used', 'int', 'bytes', 'V8 heap used by the main isolate (not the workflow worker thread)');
    cpu = tagged.createCounter('steward_process_cpu', 'ms', 'CPU time used by the worker process');
  } catch (err) {
    sink.warn({ err }, 'process metrics setup failed; process metrics are off for this run');
    return () => {};
  }

  let prev: ProcessReading | undefined;
  let carry: ProcessSample['carry'] | undefined;
  let warned = false;

  const tick = () => {
    try {
      const now = read();
      const sample = sampleProcess(now, prev, carry);
      prev = now;
      carry = sample.carry;
      rss.set(sample.rssBytes);
      heap.set(sample.heapUsedBytes);
      cpu.add(sample.cpuUserMs, { mode: 'user' });
      cpu.add(sample.cpuSystemMs, { mode: 'system' });
    } catch (err) {
      if (warned) return;
      warned = true;
      sink.warn({ err }, 'process metrics sample failed; further failures are not logged');
    }
  };

  tick();
  const timer = setInterval(tick, PROCESS_METRICS_INTERVAL_MS);
  timer.unref();
  processMetricsStop = () => {
    clearInterval(timer);
    processMetricsStop = undefined;
  };
  return processMetricsStop;
}

export function createLastFailureGauge(
  meter: Pick<ProcessMeter, 'createGauge'>,
  sink: Pick<Logger, 'warn'> = log,
): ReturnType<ProcessMeter['createGauge']> | undefined {
  try {
    return meter.createGauge(
      'steward_activity_last_failure_timestamp',
      'int',
      'seconds',
      'Unix time of the last counted failure of an activity type in this process',
    );
  } catch (err) {
    sink.warn({ err }, 'last-failure gauge setup failed; it is off for this run');
    return undefined;
  }
}

export function installTemporalRuntime(worker: WorkerKind, env: Record<string, string | undefined> = process.env): Runtime {
  const metrics = sdkMetricsOptions(env, worker);
  const runtime = Runtime.install({
    logger: temporalLogger(),
    telemetryOptions: {
      logging: {
        filter: { core: 'WARN', other: 'WARN' },
        forward: {},
      },
      ...(metrics ? { metrics } : {}),
    },
  });
  if (metrics) startProcessMetrics(runtime.metricMeter, worker);
  return runtime;
}
