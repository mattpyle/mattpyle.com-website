import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { STEWARD_DIR } from '../config.js';
import { connectCdp } from './cdp-connection.js';
import { signRequestsTo } from './request-signing-interceptor.js';
import { isExpectedDraftNonFinding, type AxeViolation } from './audit-map.js';
import { killTree } from './proc.js';
import { tempRunName } from './audit-engine.js';
import type { RequestSigner } from './agent-audit/request-signing.js';

export const AXE_VIEWPORT = { width: 764, height: 429 };

const LOAD_TIMEOUT_MS = 60_000;

const CACHE_DIR = path.join(STEWARD_DIR, '.cache');

export class AxeFramesError extends Error {
  constructor(url: string) {
    super(`axe cannot audit ${url}: it holds an iframe, and the single-frame run cannot see inside frames`);
    this.name = 'AxeFramesError';
  }
}

let chain: Promise<unknown> = Promise.resolve();

function exclusively<T>(work: () => Promise<T>): Promise<T> {
  const run = chain.then(work, work);
  chain = run.catch(() => {});
  return run;
}

let axeSource: string | undefined;

async function readAxeSource(): Promise<string> {
  axeSource ??= await fs.readFile(createRequire(import.meta.url).resolve('axe-core/axe.js'), 'utf8');
  return axeSource;
}

const sweptRuns = new Set<string>();

export async function axeCacheForRun(runId: string): Promise<string> {
  const name = `axe-cache-${runId.replace(/[^A-Za-z0-9-]/g, '_')}`;
  return exclusively(async () => {
    if (!sweptRuns.has(name)) {
      sweptRuns.add(name);
      const entries = await fs.readdir(CACHE_DIR).catch(() => [] as string[]);
      await Promise.all(
        entries
          .filter((entry) => (entry.startsWith('axe-cache-') && entry !== name) || entry.startsWith('axe-profile-'))
          .map((entry) => fs.rm(path.join(CACHE_DIR, entry), { recursive: true, force: true }).catch(() => {})),
      );
    }
    const dir = path.join(CACHE_DIR, name);
    await fs.mkdir(dir, { recursive: true });
    return dir;
  });
}

export async function runAxeInChrome(
  url: string,
  signal: AbortSignal,
  opts: { userAgent?: string; signer?: RequestSigner | null; cacheDir: string },
): Promise<{ violations: AxeViolation[]; raw: AxeViolation[] }> {
  return exclusively(() => audit(url, signal, opts));
}

async function audit(
  url: string,
  signal: AbortSignal,
  opts: { userAgent?: string; signer?: RequestSigner | null; cacheDir: string },
): Promise<{ violations: AxeViolation[]; raw: AxeViolation[] }> {
  signal.throwIfAborted();
  const source = await readAxeSource();
  const { launch } = await import('chrome-launcher');
  const userDataDir = path.join(CACHE_DIR, tempRunName('axe-profile'));
  await fs.mkdir(userDataDir, { recursive: true });
  const launched = await launch({
    chromeFlags: [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      `--disk-cache-dir=${opts.cacheDir}`,
      ...(opts.userAgent ? [`--user-agent=${opts.userAgent}`] : []),
    ],
    userDataDir,
  });
  let connection: Awaited<ReturnType<typeof connectCdp>> | undefined;
  let interceptor: ReturnType<typeof signRequestsTo> | undefined;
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
    await fs.rm(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
  };
  const aborted = new Promise<never>((_, reject) => {
    const onAbort = () => {
      void shutdown();
      reject(signal.reason ?? new Error('the axe run was cancelled'));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  aborted.catch(() => {});

  const work = (async () => {
    connection = await connectCdp(launched.port);
    const cdp = connection;
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send(
      'Emulation.setDeviceMetricsOverride',
      { ...AXE_VIEWPORT, deviceScaleFactor: 1, mobile: false },
      sessionId,
    );
    if (opts.signer) {
      interceptor = signRequestsTo(cdp, { origin: new URL(url).origin, signer: opts.signer });
      await interceptor.attach(sessionId);
    }
    const loaded = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error(`${url} did not finish loading in ${LOAD_TIMEOUT_MS / 1000}s`));
      }, LOAD_TIMEOUT_MS);
      const off = cdp.on((message) => {
        if (message.sessionId !== sessionId || message.method !== 'Page.loadEventFired') return;
        clearTimeout(timer);
        off();
        resolve();
      });
    });
    loaded.catch(() => {});
    const navigated = await cdp.send('Page.navigate', { url }, sessionId);
    if (navigated.errorText) throw new Error(`${url} did not load: ${navigated.errorText}`);
    await loaded;

    const frames = await cdp.send(
      'Runtime.evaluate',
      { expression: 'document.querySelectorAll("iframe, frame").length', returnByValue: true },
      sessionId,
    );
    if (frames.result?.value > 0) throw new AxeFramesError(url);

    await cdp.send('Runtime.evaluate', { expression: source, returnByValue: true }, sessionId);
    const outcome = await cdp.send(
      'Runtime.evaluate',
      { expression: 'axe.run({}).then((result) => JSON.stringify(result.violations))', awaitPromise: true, returnByValue: true },
      sessionId,
    );
    if (outcome.exceptionDetails) {
      const thrown = outcome.exceptionDetails.exception?.description ?? outcome.exceptionDetails.text;
      throw new Error(`axe threw on ${url}: ${String(thrown).split('\n')[0]}`);
    }
    const raw = JSON.parse(outcome.result.value) as AxeViolation[];
    return { violations: raw.filter((v) => !isExpectedDraftNonFinding(v)), raw };
  })();

  try {
    return await Promise.race([work, aborted]);
  } finally {
    work.catch(() => {});
    await shutdown();
  }
}
