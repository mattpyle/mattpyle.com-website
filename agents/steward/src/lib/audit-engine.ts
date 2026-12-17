import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { createRequire } from 'node:module';
import { STEWARD_DIR } from '../config.js';
import { runCancellable, killTree } from './proc.js';
import {
  lighthouseMetrics,
  agenticChecks,
  isExpectedDraftNonFinding,
  type AxeViolation,
  type LighthouseLike,
  type AgenticCheck,
} from './audit-map.js';
import type { RequestSigner } from './agent-audit/request-signing.js';
import { connectCdp, type CdpConnection } from './cdp-connection.js';
import { signRequestsTo, type SigningInterceptor } from './request-signing-interceptor.js';

const CACHE_DIR = path.join(STEWARD_DIR, '.cache');

let tempRunSeq = 0;

export function tempRunName(prefix: string): string {
  return `${prefix}-${process.pid}-${Date.now()}-${tempRunSeq++}`;
}

export async function runAxe(
  url: string,
  signal: AbortSignal,
  opts: { userAgent?: string; chromeOptions?: string[] } = {},
): Promise<{ violations: AxeViolation[]; raw: AxeViolation[] }> {
  const outDir = os.tmpdir();
  const outName = `${tempRunName('steward-axe')}.json`;
  const outFile = path.join(outDir, outName);

  const require = createRequire(import.meta.url);
  const axeCli = require.resolve('@axe-core/cli/dist/src/bin/cli.js');

  const chromeOptions = ['headless', 'no-sandbox', 'disable-gpu', ...(opts.chromeOptions ?? [])];
  if (opts.userAgent) chromeOptions.push(`user-agent=${opts.userAgent}`);

  const res = await runCancellable(
    process.execPath,
    [axeCli, url, '--exit', '--save', outName, '--chrome-options', chromeOptions.join(',')],
    { signal, cwd: outDir },
  );

  let parsed: Array<{ violations?: AxeViolation[] }> = [];
  try {
    parsed = JSON.parse(await fs.readFile(outFile, 'utf8')) as Array<{ violations?: AxeViolation[] }>;
  } catch {
    throw new Error(`axe produced no result file (exit ${res.exitCode}):\n${res.stderr.slice(-2000)}`);
  } finally {
    await fs.rm(outFile, { force: true }).catch(() => {});
  }

  const raw = parsed.flatMap((r) => r.violations ?? []);
  return { violations: raw.filter((v) => !isExpectedDraftNonFinding(v)), raw };
}

export async function runLighthouse(
  url: string,
  signal: AbortSignal,
  opts: { flags?: Record<string, unknown>; chromeFlags?: string[]; signing?: { signer: RequestSigner; origin: string } } = {},
): Promise<LighthouseLike> {
  signal.throwIfAborted();
  const { launch } = await import('chrome-launcher');
  const userDataDir = path.join(CACHE_DIR, tempRunName('chrome'));
  await fs.mkdir(userDataDir, { recursive: true });
  const launched = await launch({
    chromeFlags: ['--headless=new', '--no-sandbox', '--disable-gpu', ...(opts.chromeFlags ?? [])],
    userDataDir,
  });
  let connection: CdpConnection | undefined;
  let interceptor: SigningInterceptor | undefined;
  const shutdown = async () => {
    interceptor?.stop();
    connection?.close();
    try {
      await launched.kill();
    } catch {
    }
    try {
      killTree(launched.pid);
    } catch {
    }
    try {
      await fs.rm(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
    }
  };
  const aborted = new Promise<never>((_, reject) => {
    const onAbort = () => {
      void shutdown();
      reject(signal.reason ?? new Error('the Lighthouse run was cancelled'));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  aborted.catch(() => {});
  const work = (async () => {
    if (opts.signing) {
      connection = await connectCdp(launched.port);
      interceptor = signRequestsTo(connection, opts.signing);
      await interceptor.watchNewPages();
    }
    const { default: lighthouse } = await import('lighthouse');
    const gather = async () => {
      const runnerResult = await lighthouse(url, {
        port: launched.port,
        output: 'json',
        logLevel: 'error',
        ...(opts.flags ?? {}),
      });
      return (runnerResult?.lhr ?? {}) as LighthouseLike;
    };
    if (!opts.signing) return gather();
    const { withSignedLighthouseFetches } = await import('./lighthouse-signed-fetch.js');
    return withSignedLighthouseFetches(opts.signing, gather);
  })();
  try {
    return await Promise.race([work, aborted]);
  } finally {
    work.catch(() => {});
    await shutdown();
  }
}

export interface RawAudit {
  url: string;
  lhr: LighthouseLike;
  scores: Record<string, number>;
  agenticChecks: AgenticCheck[];
  failedAudits: string[];
  axeViolations: AxeViolation[];
  axeFiltered: number;
  durations: { axeMs: number; lighthouseMs: number };
}

export interface AuditRunners {
  axe: typeof runAxe;
  lighthouse: typeof runLighthouse;
}

export async function auditUrl(
  url: string,
  signal: AbortSignal,
  opts: { userAgent?: string; signer?: RequestSigner | null; runners?: Partial<AuditRunners>; skipLighthouse?: boolean } = {},
): Promise<RawAudit> {
  const axe = opts.runners?.axe ?? runAxe;
  const lighthouse = opts.runners?.lighthouse ?? runLighthouse;

  const axeStarted = Date.now();
  const { violations, raw: axeRaw } = await axe(url, signal, { userAgent: opts.userAgent });
  const axeMs = Date.now() - axeStarted;

  if (opts.skipLighthouse) {
    return {
      url,
      lhr: {},
      scores: {},
      agenticChecks: [],
      failedAudits: [],
      axeViolations: violations,
      axeFiltered: axeRaw.length - violations.length,
      durations: { axeMs, lighthouseMs: 0 },
    };
  }

  const lhStarted = Date.now();
  const lhr = await lighthouse(url, signal, {
    ...(opts.userAgent ? { flags: { emulatedUserAgent: opts.userAgent }, chromeFlags: [`--user-agent=${opts.userAgent}`] } : {}),
    ...(opts.signer ? { signing: { signer: opts.signer, origin: new URL(url).origin } } : {}),
  });
  const lighthouseMs = Date.now() - lhStarted;

  const metrics = lighthouseMetrics(lhr, url);

  return {
    url,
    lhr,
    scores: metrics.scores,
    agenticChecks: agenticChecks(lhr),
    failedAudits: metrics.failedAudits ?? [],
    axeViolations: violations,
    axeFiltered: axeRaw.length - violations.length,
    durations: { axeMs, lighthouseMs },
  };
}
