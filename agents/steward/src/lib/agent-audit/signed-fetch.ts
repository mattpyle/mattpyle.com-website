import { AUDIT_USER_AGENT, DEFAULT_POLICY } from './safe-fetch.js';
import { signerFromEnv, signingFetch, type RequestSigner } from './request-signing.js';

export function stewardFetch(base: typeof fetch = fetch, signer: RequestSigner | null = signerFromEnv()): typeof fetch {
  return signingFetch(base, signer, AUDIT_USER_AGENT, DEFAULT_POLICY.maxRedirects);
}
