export const RETRO_ROUTES = [
  '/',
  '/about',
  '/writing',
  '/projects',
  '/changelog',
  '/changelog/public-scorecard/',
  '/fix-log',
  '/fix-log/the-webmcp-post-sent-readers-to-its-tools-through-a-redirect/',
  '/scorecard',
  '/activity',
  '/steward',
  '/argus',
  '/webmcp',
  '/audit',
  '/audit?url=https://example.com',
  '/audit?url=file:///etc/hosts',
  '/writing/accessibility-and-ai/',
  '/design-system',
  '/404',
];

export const RETRO_ROUTE_STATUS = { '/audit?url=file:///etc/hosts': 400 };

/**
 * @param {string} list
 */
export function selectRoutes(list) {
  const names = list
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  const pathOf = (/** @type {string} */ name) => (name.startsWith('/') ? name : `/${name}`);
  return {
    routes: names.length > 0 ? names.map(pathOf) : RETRO_ROUTES,
    unknown: names.filter((name) => !RETRO_ROUTES.includes(pathOf(name))),
  };
}
