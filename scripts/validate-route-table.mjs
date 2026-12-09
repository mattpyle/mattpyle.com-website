import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const routeTablePath = `${root}.vercel/output/config.json`;

export const POST_ENDPOINTS = Object.freeze(['/a2a', '/mcp']);

/**
 * @param {{ src?: string, status?: number, methods?: string[], continue?: boolean, handle?: string }[]} routes
 * @param {string} path
 * @param {string} method
 */
export function answerFor(routes, path, method) {
  for (const route of routes) {
    if (route.handle || typeof route.src !== 'string') continue;
    if (route.methods && !route.methods.map((name) => name.toUpperCase()).includes(method)) continue;
    if (!new RegExp(route.src).test(path)) continue;
    if (route.status !== undefined && route.status >= 300 && route.status < 400) {
      return { kind: 'redirect', status: route.status, src: route.src };
    }
    if (!route.continue) return { kind: 'served', src: route.src };
  }
  return { kind: 'unrouted' };
}

/** @param {Parameters<typeof answerFor>[0]} routes */
export function findPostFailures(routes) {
  const failures = [];
  for (const path of POST_ENDPOINTS) {
    const answer = answerFor(routes, path, 'POST');
    if (answer.kind === 'redirect') {
      failures.push(`POST ${path} is answered with ${answer.status} by the route ${answer.src}`);
    } else if (answer.kind === 'unrouted') {
      failures.push(`POST ${path} matches no route`);
    }
  }
  return failures;
}

export function main(tablePath = routeTablePath) {
  const { routes } = JSON.parse(readFileSync(tablePath, 'utf8'));
  const failures = findPostFailures(routes);
  if (failures.length > 0) {
    console.error('validate-route-table: a client that does not follow redirects on POST loses an endpoint:\n');
    for (const failure of failures) console.error(`  - ${failure}`);
    return 1;
  }
  console.log(`validate-route-table: ${POST_ENDPOINTS.join(' and ')} answer a POST without a redirect.`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
