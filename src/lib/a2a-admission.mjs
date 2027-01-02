import { createA2aObserver } from './a2a-observations.mjs';
import { observeWithoutFailingResponse } from './observe-without-failing.mjs';
import { deliverObservation } from './observation-delivery.mjs';

/** @param {Response} response */
function deliveryResult(response) {
  const result = response.headers.get('x-ebsy-result');
  switch (response.status) {
    case 204: return result === 'admitted' ? 'accepted' : result === 'duplicate' ? 'duplicate' : 'unknown';
    case 400: case 413: case 415: return 'invalid';
    case 401: case 403: return 'denied';
    case 409: return 'conflict';
    case 410: return 'expired';
    case 429: return result === 'full' ? 'full' : 'unknown';
    case 503: return result === 'closed' ? 'disabled' : 'unknown';
    default: return 'unknown';
  }
}

export function coverageAliases({ eventId, requestId, linkEvidence, conversationRef, taskRef }) {
  if (typeof eventId !== 'string' || !/^e-[0-9a-f]{32}$/.test(eventId)) return;
  if (typeof requestId !== 'string' || !/^req-[0-9a-f]{32}$/.test(requestId)) return;
  const linked = (linkEvidence === 'server_issued' || linkEvidence === 'server_resolved')
    && typeof conversationRef === 'string' && /^ctx-[0-9a-f]{32}$/.test(conversationRef)
    && typeof taskRef === 'string' && /^task-[0-9a-f]{32}$/.test(taskRef);
  return [eventId, requestId, linked ? conversationRef : '-', linked ? taskRef : '-'].join(' ');
}

/** @param {Record<string, string | undefined>} env */
export function configuredA2aObserver(env) {
  if (env.EBSY_A2A_ENABLED !== 'true' || env.VERCEL !== '1' || env.VERCEL_ENV !== 'production') return undefined;
  const { EBSY_A2A_URL: url, EBSY_A2A_KEY: key, EBSY_A2A_TOKEN: token } = env;
  if (!key || !/^[a-f0-9]{64}$/.test(key) || !token || !/^[A-Za-z0-9._~-]{32,}$/.test(token) || key === token) return undefined;
  if (url !== 'https://ebsy-receiver.vercel.app/a2a') return undefined;

  return createA2aObserver({
    key: Buffer.from(key, 'hex'),
    coverage(signed, category, row) {
      const aliases = coverageAliases(row);
      if (!aliases) return;
      return result => observeWithoutFailingResponse(async () => {
        const origin = await signed ? 'signed' : 'other';
        console.info(`ebsy-a2a-v2 ${origin} ${category} ${result} ${aliases}`);
      });
    },
    sink(row, _hour, report) {
      async function send() {
        const signal = AbortSignal.timeout(1500);
        try {
          const response = await deliverObservation(url, token, row, () => report?.('attempt'), signal);
          report?.(response ? deliveryResult(response) : 'noidentity');
        } catch {
          report?.(signal.aborted ? 'timeout' : 'error');
        }
      }
      const pending = send();
      observeWithoutFailingResponse(() => pending);
      return pending;
    },
  });
}
