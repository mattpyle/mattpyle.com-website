import { createA2aObserver } from './a2a-observations.mjs';
import { observeWithoutFailingResponse } from './observe-without-failing.mjs';
import { deliverObservation } from './observation-delivery.mjs';

/** @param {Record<string, string | undefined>} env */
export function configuredA2aObserver(env) {
  if (env.EBSY_A2A_ENABLED !== 'true' || env.VERCEL !== '1' || env.VERCEL_ENV !== 'production') return undefined;
  const { EBSY_A2A_URL: url, EBSY_A2A_KEY: key, EBSY_A2A_TOKEN: token } = env;
  if (!key || !/^[a-f0-9]{64}$/.test(key) || !token || !/^[A-Za-z0-9._~-]{32,}$/.test(token) || key === token) return undefined;
  if (url !== 'https://ebsy-receiver.vercel.app/a2a') return undefined;

  return createA2aObserver({
    key: Buffer.from(key, 'hex'),
    sink(row) {
      const pending = deliverObservation(url, token, row);
      observeWithoutFailingResponse(() => pending);
      return pending;
    },
  });
}
