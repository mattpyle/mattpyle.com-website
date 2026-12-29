import { getContext } from '@vercel/oidc';
import { createA2aObserver } from './a2a-observations.mjs';
import { observeWithoutFailingResponse } from './observe-without-failing.mjs';

function requestIdentity() {
  const identity = getContext().headers?.['x-vercel-oidc-token'];
  if (typeof identity !== 'string' || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(identity)) return;
  try {
    const payload = JSON.parse(Buffer.from(identity.split('.')[1], 'base64url').toString('utf8'));
    if (Number.isSafeInteger(payload.exp) && payload.exp * 1000 > Date.now()) return identity;
  } catch {
    return;
  }
}

/** @param {Record<string, string | undefined>} env */
export function configuredA2aObserver(env) {
  if (env.EBSY_A2A_ENABLED !== 'true' || env.VERCEL !== '1' || env.VERCEL_ENV !== 'production') return undefined;
  const { EBSY_A2A_URL: url, EBSY_A2A_KEY: key, EBSY_A2A_TOKEN: token } = env;
  if (!key || !/^[a-f0-9]{64}$/.test(key) || !token || !/^[A-Za-z0-9._~-]{32,}$/.test(token) || key === token) return undefined;
  if (url !== 'https://ebsy-receiver.vercel.app/a2a') return undefined;

  return createA2aObserver({
    key: Buffer.from(key, 'hex'),
    sink(row) {
      const identity = requestIdentity();
      if (!identity) return;
      const pending = fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'x-vercel-trusted-oidc-idp-token': identity,
        },
        body: JSON.stringify(row),
        signal: AbortSignal.timeout(1500),
        redirect: 'error',
      }).then(response => response.body?.cancel());
      observeWithoutFailingResponse(() => pending);
      return pending;
    },
  });
}
