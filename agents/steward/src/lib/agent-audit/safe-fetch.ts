import dns from 'node:dns/promises';
import { Agent, fetch as undiciFetch } from 'undici';
import { classifyAddress } from './net.js';
import { pinnedLookup, type PinnedAddress } from './pinning.js';
import { signerFromEnv, type RequestSigner } from './request-signing.js';

export const AUDIT_VERSION = '0.2.0';

export const AUDIT_USER_AGENT = `steward-audit/${AUDIT_VERSION} (+https://www.mattpyle.com/steward)`;

export const BLOCKED_REASON_MARKERS = Object.freeze({
  privateAddress: 'resolves to',
  embeddedCredentials: 'carries embedded credentials',
  unsupportedScheme: 'unsupported scheme',
});

export interface FetchPolicy {
  maxRedirects: number;
  maxBytes: number;
  perRequestTimeoutMs: number;
  totalBudgetMs: number;
  allowedPrivateHosts: string[];
}

export const DEFAULT_POLICY: FetchPolicy = {
  maxRedirects: 5,
  maxBytes: 5 * 1024 * 1024,
  perRequestTimeoutMs: 15_000,
  totalBudgetMs: 120_000,
  allowedPrivateHosts: [],
};

export class BlockedTargetError extends Error {
  constructor(
    readonly url: string,
    readonly reason: string,
  ) {
    super(`refused ${url}: ${reason}`);
    this.name = 'BlockedTargetError';
  }
}

export class BudgetExhaustedError extends Error {
  constructor(readonly url: string) {
    super(`audit time budget exhausted before fetching ${url}`);
    this.name = 'BudgetExhaustedError';
  }
}

export interface SafeResponse {
  requestedUrl: string;
  url: string;
  status: number;
  headers: Record<string, string>;
  body: string;
  truncated: boolean;
  bytes: number;
  redirects: string[];
  elapsedMs: number;
}

export interface SafeFetchInit {
  method?: 'GET' | 'HEAD';
  headers?: Record<string, string>;
}

export async function assertConnectableUrl(rawUrl: string, policy: FetchPolicy): Promise<void> {
  await vetConnectableUrl(rawUrl, policy);
}

export async function vetConnectableUrl(
  rawUrl: string,
  policy: FetchPolicy,
): Promise<PinnedAddress[] | null> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new BlockedTargetError(rawUrl, 'not a valid absolute URL');
  }
  return vetAndResolve(url, policy);
}

async function vetAndResolve(url: URL, policy: FetchPolicy): Promise<PinnedAddress[] | null> {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new BlockedTargetError(
      url.href,
      `${BLOCKED_REASON_MARKERS.unsupportedScheme} "${url.protocol}" — only http and https are fetched`,
    );
  }
  if (url.username || url.password) {
    throw new BlockedTargetError(url.href, `the URL ${BLOCKED_REASON_MARKERS.embeddedCredentials}`);
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const exempt = policy.allowedPrivateHosts.includes(hostname);

  let addresses: PinnedAddress[];
  try {
    addresses = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch (err) {
    if (exempt) return null;
    throw new BlockedTargetError(url.href, `DNS lookup failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (addresses.length === 0) {
    if (exempt) return null;
    throw new BlockedTargetError(url.href, 'DNS returned no addresses');
  }

  if (!exempt) {
    for (const { address } of addresses) {
      const reason = classifyAddress(address);
      if (reason) {
        console.warn(
          JSON.stringify({
            event: 'audit-refused-private-address',
            host: hostname,
            addresses: addresses.map((a) => a.address),
            reason,
          }),
        );
        throw new BlockedTargetError(
          url.href,
          `${hostname} ${BLOCKED_REASON_MARKERS.privateAddress} a private address`,
        );
      }
    }
  }
  return addresses;
}

type UndiciResponse = Awaited<ReturnType<typeof undiciFetch>>;

async function readCapped(res: UndiciResponse, maxBytes: number): Promise<{ text: string; bytes: number; truncated: boolean }> {
  if (!res.body) return { text: '', bytes: 0, truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    if (bytes + value.byteLength > maxBytes) {
      chunks.push(value.subarray(0, maxBytes - bytes));
      bytes = maxBytes;
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    bytes += value.byteLength;
  }
  return { text: Buffer.concat(chunks).toString('utf8'), bytes, truncated };
}

export class SafeFetcher {
  readonly policy: FetchPolicy;
  readonly signer: RequestSigner | null;
  private readonly deadline: number;
  private requestCount = 0;

  constructor(
    policy: Partial<FetchPolicy> = {},
    now: number = Date.now(),
    signer: RequestSigner | null = signerFromEnv(),
    readonly signal?: AbortSignal,
  ) {
    this.policy = { ...DEFAULT_POLICY, ...policy };
    this.deadline = now + this.policy.totalBudgetMs;
    this.signer = signer;
  }

  throwIfStopped(): void {
    if (this.signal?.aborted) throw this.signal.reason;
  }

  private untilStopped<T>(work: Promise<T>): Promise<T> {
    const signal = this.signal;
    if (!signal) return work;
    return new Promise<T>((resolve, reject) => {
      const stop = () => reject(signal.reason);
      if (signal.aborted) {
        stop();
        return;
      }
      signal.addEventListener('abort', stop, { once: true });
      work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
    });
  }

  remainingMs(): number {
    return Math.max(0, this.deadline - Date.now());
  }

  get requests(): number {
    return this.requestCount;
  }

  async fetch(rawUrl: string, init: SafeFetchInit = {}): Promise<SafeResponse> {
    const started = Date.now();
    const requestedUrl = rawUrl;
    const redirects: string[] = [];
    let current: URL;
    try {
      current = new URL(rawUrl);
    } catch {
      throw new BlockedTargetError(rawUrl, 'not a valid absolute URL');
    }

    for (let hop = 0; ; hop++) {
      this.throwIfStopped();
      const remaining = this.remainingMs();
      if (remaining <= 0) throw new BudgetExhaustedError(current.href);
      const pinned = await this.untilStopped(vetAndResolve(current, this.policy));
      this.throwIfStopped();

      const controller = new AbortController();
      const signal = this.signal ? AbortSignal.any([controller.signal, this.signal]) : controller.signal;
      const budgeted = Math.min(this.policy.perRequestTimeoutMs, remaining);
      const timeout = setTimeout(
        () => controller.abort(new Error(`request exceeded ${budgeted}ms (headers and body)`)),
        budgeted,
      );
      const dispatcher = pinned ? new Agent({ connect: { lookup: pinnedLookup(pinned) } }) : undefined;
      try {
        this.requestCount++;
        const method = init.method ?? 'GET';
        const signature = this.signer ? this.signer.headersFor(current, method) : {};
        const res = await undiciFetch(current.href, {
          method,
          redirect: 'manual',
          signal,
          ...(dispatcher ? { dispatcher } : {}),
          headers: {
            'user-agent': AUDIT_USER_AGENT,
            accept: '*/*',
            ...init.headers,
            ...signature,
          },
        });

        const location = res.headers.get('location');
        if (res.status >= 300 && res.status < 400 && location) {
          await res.body?.cancel().catch(() => {});
          if (hop >= this.policy.maxRedirects) {
            throw new BlockedTargetError(requestedUrl, `more than ${this.policy.maxRedirects} redirects`);
          }
          let next: URL;
          try {
            next = new URL(location, current);
          } catch {
            throw new BlockedTargetError(current.href, `redirect to an unparseable Location: "${location}"`);
          }
          redirects.push(next.href);
          current = next;
          continue;
        }

        const headers: Record<string, string> = {};
        for (const [key, value] of res.headers) headers[key.toLowerCase()] = value;
        const { text, bytes, truncated } = await readCapped(res, this.policy.maxBytes);
        return {
          requestedUrl,
          url: current.href,
          status: res.status,
          headers,
          body: text,
          truncated,
          bytes,
          redirects,
          elapsedMs: Date.now() - started,
        };
      } catch (err) {
        this.throwIfStopped();
        throw err;
      } finally {
        clearTimeout(timeout);
        if (dispatcher) await dispatcher.destroy().catch(() => {});
      }
    }
  }
}
