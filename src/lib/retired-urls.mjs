export const RETIRED_SECTIONS = Object.freeze({
  '/builds': '/projects',
});

const SECTION = /^(\/[^/.]+)(\.md)?(\/.*)?$/;

/**
 * @param {string} pathname
 * @returns {string | null}
 */
export function retiredUrlRedirect(pathname) {
  const match = pathname.match(SECTION);
  if (!match) return null;
  const target = RETIRED_SECTIONS[match[1]];
  if (!target) return null;
  if (match[2]) return `${target}.md`;
  return `${target}${match[3] ?? '/'}`;
}

export const RETIRED_URL_MATCHER = ['/builds/:path*', '/builds.md'];
