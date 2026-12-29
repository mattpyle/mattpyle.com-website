import { createA2aObserver } from './a2a-observations.mjs';
import { observeWithoutFailingResponse } from './observe-without-failing.mjs';

/** @param {Record<string, string | undefined>} env */
export function configuredA2aObserver(env) {
  if (env.EBSY_A2A_ENABLED !== 'true') return undefined;
  const { EBSY_A2A_URL: url, EBSY_A2A_KEY: key, EBSY_A2A_TOKEN: token } = env;
  if (!key || !/^[a-f0-9]{64}$/.test(key) || !token || !/^[A-Za-z0-9._~-]{32,}$/.test(token) || key === token) return undefined;
  const endpoint = url && URL.parse(url);
  if (!endpoint || endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return undefined;

  return createA2aObserver({
    key: Buffer.from(key, 'hex'),
    sink(row) {
      const pending = fetch(endpoint.href, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(row),
        signal: AbortSignal.timeout(1500),
        redirect: 'error',
      }).then(response => response.body?.cancel());
      observeWithoutFailingResponse(() => pending);
      return pending;
    },
  });
}
