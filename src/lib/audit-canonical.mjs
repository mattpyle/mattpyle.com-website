/**
 * @param {URL} url
 * @returns {string | null}
 */
export function canonicalAuditRedirect(url) {
  const params = url.searchParams;
  const keys = [...params.keys()];
  if (keys.length === 0) return null;
  if (keys.length === 1 && keys[0] === 'url') return null;
  const asked = params.get('url');
  return asked ? `${url.pathname}?url=${encodeURIComponent(asked)}` : url.pathname;
}
