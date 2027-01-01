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
 */
export function deliverObservation(url, token, row) {
  const identity = requestIdentity();
  if (!identity) return;
  return fetch(url, {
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
}
