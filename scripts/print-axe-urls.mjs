import { pathToFileURL } from 'node:url';
import { RETRO_ROUTES } from './lib/retro-routes.mjs';

export const AXE_ORIGIN = 'http://localhost:4321';

/** @param {string[]} routes */
export function axeUrls(routes = RETRO_ROUTES) {
  return routes.map((route) => `${AXE_ORIGIN}${route}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(`${axeUrls().join('\n')}\n`);
}
