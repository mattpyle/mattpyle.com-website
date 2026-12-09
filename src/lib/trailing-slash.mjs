import { AGENT_SURFACE_PATHS, WELL_KNOWN_SURFACE_PATHS } from './agent-surfaces.mjs';

const EXTENSIONLESS_DOCUMENTS = new Set(
  [...AGENT_SURFACE_PATHS, ...WELL_KNOWN_SURFACE_PATHS].filter(
    (path) => !path.slice(path.lastIndexOf('/') + 1).includes('.')
  )
);

/**
 * @param {string} pathname
 * @returns {string | null}
 */
export function trailingSlashRedirectFor(pathname) {
  if (pathname.endsWith('/')) return null;
  if (EXTENSIONLESS_DOCUMENTS.has(pathname)) return null;
  const finalSegment = pathname.slice(pathname.lastIndexOf('/') + 1);
  if (finalSegment.includes('.')) return null;
  return `${pathname}/`;
}
