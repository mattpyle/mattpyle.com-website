import { AsyncLocalStorage } from 'node:async_hooks';
import { Fetcher } from 'lighthouse/core/gather/fetcher.js';
import { readSignedResource } from './agent-audit/signed-resource.js';
import { signingFetch, type RequestSigner } from './agent-audit/request-signing.js';
import { AUDIT_USER_AGENT, DEFAULT_POLICY } from './agent-audit/safe-fetch.js';

interface SignedRun {
  origin: string;
  signedFetch: typeof fetch;
}

const runs = new AsyncLocalStorage<SignedRun>();

const original = Fetcher.prototype.fetchResource;

Fetcher.prototype.fetchResource = async function fetchResource(this: Fetcher, url, options = { timeout: 2_000 }) {
  const run = runs.getStore();
  if (!run || new URL(url).origin !== run.origin || (globalThis as { isLightrider?: boolean }).isLightrider) {
    return original.call(this, url, options);
  }
  const controller = new AbortController();
  try {
    const read = await this._wrapWithTimeout(
      readSignedResource(run.signedFetch, url, { origin: run.origin, signal: controller.signal }),
      options.timeout,
    );
    return read ?? (await original.call(this, url, options));
  } catch (err) {
    controller.abort();
    throw err;
  }
};

export function withSignedLighthouseFetches<T>(
  signing: { signer: RequestSigner; origin: string },
  work: () => Promise<T>,
  base: typeof fetch = fetch,
): Promise<T> {
  return runs.run(
    { origin: signing.origin, signedFetch: signingFetch(base, signing.signer, AUDIT_USER_AGENT, DEFAULT_POLICY.maxRedirects) },
    work,
  );
}
