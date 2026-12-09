import { trailingSlashRedirectFor } from './trailing-slash.mjs';

export const ON_DEMAND_PATHS = ['/activity', '/activity/', '/activity.md', '/activity.json'];

const ON_DEMAND = new Set(ON_DEMAND_PATHS);

/**
 * @param {string} pathname
 * @param {string} search
 * @returns {string | null}
 */
export function canonicalOnDemandPath(pathname, search) {
  if (!search) return null;
  if (!ON_DEMAND.has(pathname)) return null;
  return trailingSlashRedirectFor(pathname) ?? pathname;
}
