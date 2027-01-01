import fs from 'node:fs/promises';
import path from 'node:path';
import { STEWARD_DIR } from '../config.js';
import { tempRunName } from './audit-engine.js';
import { killTree } from './proc.js';
import { withSignature, type RequestSigner } from './agent-audit/request-signing.js';
import { VERCEL_BYPASS_HEADER } from './vercel-bypass.mjs';
import { CheckBroken, CheckUnavailable, type PageProbe, type Viewport } from './verify-checks.js';

const LOAD_TIMEOUT_MS = 30_000;

export interface SettleRule {
  minMs: number;
  quietMs: number;
  maxMs: number;
}

export const SETTLE_MIN_MS = 3_000;
export const SETTLE_QUIET_MS = 1_000;
export const SETTLE_MAX_MS = 10_000;
export const DEFAULT_SETTLE: SettleRule = { minMs: SETTLE_MIN_MS, quietMs: SETTLE_QUIET_MS, maxMs: SETTLE_MAX_MS };

export function settleExpression(rule: SettleRule): string {
  return `new Promise((resolve) => {
  const start = performance.now();
  let last = start;
  const observer = new MutationObserver(() => { last = performance.now(); });
  observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  const tick = () => {
    const now = performance.now();
    if ((now - start >= ${rule.minMs} && now - last >= ${rule.quietMs}) || now - start >= ${rule.maxMs}) {
      observer.disconnect();
      resolve(Math.round(now - start));
    } else setTimeout(tick, 100);
  };
  tick();
})`;
}

interface Pending {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
}

export interface ProbeBypass {
  origin: string;
  secret: string;
}

const SOCKET_CLOSED = 'Steward.socketClosed';

export async function openChromeProbe(options: {
  userAgent: string;
  bypass?: ProbeBypass;
  signer?: RequestSigner | null;
  settle?: SettleRule;
}): Promise<PageProbe & { close(): Promise<void> }> {
  const { launch } = await import('chrome-launcher');
  const userDataDir = path.join(STEWARD_DIR, '.cache', tempRunName('chrome-verify'));
  await fs.mkdir(userDataDir, { recursive: true });
  const launched = await launch({
    chromeFlags: ['--headless=new', '--no-sandbox', '--disable-gpu', `--user-agent=${options.userAgent}`],
    userDataDir,
  });

  let socket: WebSocket | undefined;
  let drop: (() => void) | undefined;
  const close = async () => {
    drop?.();
    try {
      socket?.close();
    } catch {
    }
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

  try {
    const version = (await (await fetch(`http://127.0.0.1:${launched.port}/json/version`)).json()) as {
      webSocketDebuggerUrl: string;
    };
    const ws = new WebSocket(version.webSocketDebuggerUrl);
    socket = ws;
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', () => reject(new Error('the DevTools socket did not open')), { once: true });
    });

    let nextId = 1;
    const pending = new Map<number, Pending>();
    const listeners = new Set<(message: any) => void>();
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id && pending.has(message.id)) {
        const waiter = pending.get(message.id)!;
        pending.delete(message.id);
        if (message.error) waiter.reject(new Error(message.error.message));
        else waiter.resolve(message.result);
      } else {
        for (const listener of listeners) listener(message);
      }
    });
    let dropped = false;
    drop = () => {
      dropped = true;
      for (const waiter of pending.values()) waiter.reject(new Error('the DevTools socket closed'));
      pending.clear();
      for (const listener of [...listeners]) listener({ method: SOCKET_CLOSED });
    };
    ws.addEventListener('close', drop);

    const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> => {
      if (dropped || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('the DevTools socket closed'));
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    };

    const evaluate = async (url: string, expression: string, viewport: Viewport): Promise<unknown> => {
      const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
      let onPaused: ((message: any) => void) | undefined;
      try {
        const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
        await send('Page.enable', {}, sessionId);
        await send(
          'Emulation.setDeviceMetricsOverride',
          { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: false },
          sessionId,
        );
        const bypassOrigin = options.bypass ? new URL(options.bypass.origin).origin : null;
        const signer = options.signer ?? null;
        const target = new URL(url).origin;
        if (bypassOrigin || signer) {
          onPaused = (message: any) => {
            if (message.sessionId !== sessionId || message.method !== 'Fetch.requestPaused') return;
            const { requestId, request } = message.params;
            const requestUrl = new URL(request.url);
            let headers = Object.entries(request.headers as Record<string, string>)
              .filter(([name]) => name.toLowerCase() !== VERCEL_BYPASS_HEADER)
              .map(([name, value]) => ({ name, value }));
            if (options.bypass && requestUrl.origin === bypassOrigin) headers.push({ name: VERCEL_BYPASS_HEADER, value: options.bypass.secret });
            if (signer && requestUrl.origin === target) headers = withSignature(headers, signer, requestUrl, request.method);
            send('Fetch.continueRequest', { requestId, headers }, sessionId).catch(() => {});
          };
          listeners.add(onPaused);
          const origins = [...new Set([bypassOrigin, signer ? target : null])].filter((origin) => origin !== null);
          const patterns = origins.map((origin) => ({ urlPattern: `${origin}/*`, requestStage: 'Request' }));
          await send('Fetch.enable', { patterns }, sessionId);
        }
        const loaded = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            listeners.delete(onEvent);
            reject(new CheckUnavailable(`${url} did not finish loading in ${LOAD_TIMEOUT_MS / 1000}s`));
          }, LOAD_TIMEOUT_MS);
          const onEvent = (message: any) => {
            if (message.method === SOCKET_CLOSED) {
              clearTimeout(timer);
              listeners.delete(onEvent);
              reject(new Error('the DevTools socket closed'));
              return;
            }
            if (message.sessionId !== sessionId || message.method !== 'Page.loadEventFired') return;
            clearTimeout(timer);
            listeners.delete(onEvent);
            resolve();
          };
          listeners.add(onEvent);
        });
        loaded.catch(() => {});
        const navigated = await send('Page.navigate', { url }, sessionId);
        if (navigated.errorText) throw new CheckUnavailable(`${url} did not load: ${navigated.errorText}`);
        await loaded;
        await send(
          'Runtime.evaluate',
          { expression: settleExpression(options.settle ?? DEFAULT_SETTLE), awaitPromise: true, returnByValue: true },
          sessionId,
        );
        const outcome = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
        if (outcome.exceptionDetails) {
          const thrown = outcome.exceptionDetails.exception?.description ?? outcome.exceptionDetails.text;
          throw new CheckBroken(`the expression threw on ${url}: ${String(thrown).split('\n')[0]}`);
        }
        return outcome.result?.value ?? null;
      } finally {
        if (onPaused) listeners.delete(onPaused);
        await send('Target.closeTarget', { targetId }).catch(() => {});
      }
    };

    return { evaluate, close };
  } catch (err) {
    await close();
    throw err;
  }
}
