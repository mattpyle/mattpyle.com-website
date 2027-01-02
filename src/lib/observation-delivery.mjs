import { getContext } from '@vercel/oidc';

function requestIdentity() {
  const identity = getContext().headers?.['x-vercel-oidc-token'];
  if (typeof identity !== 'string' || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(identity)) return;
  try {
    const payload = JSON.parse(atob(identity.split('.')[1].replaceAll('-', '+').replaceAll('_', '/')));
    if (Number.isSafeInteger(payload.exp) && payload.exp * 1000 > Date.now()) return identity;
  } catch {
    return;
  }
}

/**
 * @param {string} url
 * @param {string} token
 * @param {object} row
 * @param {() => void} [onAttempt]
 * @param {AbortSignal} [signal]
 */
export function deliverObservation(url, token, row, onAttempt, signal) {
  const identity = requestIdentity();
  if (!identity) return;
  onAttempt?.();
  return fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'x-vercel-trusted-oidc-idp-token': identity,
    },
    body: JSON.stringify(row),
    signal: signal ?? AbortSignal.timeout(1500),
    redirect: 'error',
  }).then(async response => {
    await response.body?.cancel();
    return response;
  });
}
