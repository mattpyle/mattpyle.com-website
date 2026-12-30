/** @typedef {{ type: string, q: number }} MediaRange */

/**
 * @param {string} header
 * @returns {MediaRange[]}
 */
export function parseAccept(header) {
  return header
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const [rawType, ...params] = part.split(';').map((piece) => piece.trim());
      let q = 1;
      for (const param of params) {
        const [key, value] = param.split('=').map((piece) => piece.trim());
        if (key === 'q') {
          const parsed = Number.parseFloat(value);
          if (Number.isFinite(parsed)) q = parsed;
        }
      }
      return { type: rawType.toLowerCase(), q };
    });
}

/** @param {string} type */
function matchesHtml(type) {
  return type === 'text/html' || type === 'text/*' || type === '*/*';
}

/** @param {string | null} acceptHeader */
export function prefersMarkdown(acceptHeader) {
  if (!acceptHeader) return false;
  const ranges = parseAccept(acceptHeader);

  const markdownRange = ranges.find((range) => range.type === 'text/markdown');
  if (!markdownRange || markdownRange.q <= 0) return false;

  const htmlQ = ranges
    .filter((range) => matchesHtml(range.type) && range.q > 0)
    .reduce((best, range) => Math.max(best, range.q), -1);

  if (htmlQ < 0) return true;
  return markdownRange.q > htmlQ;
}

/**
 * @param {string} pathname
 * @returns {string | null}
 */
export function markdownSiblingFor(pathname) {
  if (!pathname.startsWith('/')) return null;
  if (pathname === '/') return '/index.md';

  const withoutTrailingSlash = pathname.replace(/\/+$/, '');
  const lastSegment = withoutTrailingSlash.slice(withoutTrailingSlash.lastIndexOf('/') + 1);
  if (!lastSegment || lastSegment.includes('.')) return null;

  return `${withoutTrailingSlash}.md`;
}

/**
 * @param {string} pathname
 * @returns {string | null}
 */
export function pageForMarkdownSibling(pathname) {
  if (!pathname.endsWith('.md')) return null;
  const page = pathname === '/index.md' ? '/' : pathname.slice(0, -'.md'.length);
  return markdownSiblingFor(page) === pathname ? page : null;
}

export const NEGOTIATED_FETCH_HEADER = 'x-markdown-negotiated';

const CURATED_SIBLINGS = [
  /^\/writing\/[^/]+\.md$/,
  /^\/changelog\/(?!\d+\.md$)[^/]+\.md$/,
  /^\/activity\.md$/,
  /^\/audit\.md$/,
];

/**
 * @param {string} siblingPath
 * @returns {boolean}
 */
export function hasCuratedSibling(siblingPath) {
  return CURATED_SIBLINGS.some((re) => re.test(siblingPath));
}

export const NEGOTIABLE_PAGE_MATCHER = [
  '/',
  '/about',
  '/about/',
  '/argus',
  '/argus/',
  '/activity',
  '/activity/',
  '/audit',
  '/audit/',
  '/scorecard',
  '/scorecard/',
  '/steward',
  '/steward/',
  '/projects/:path*',
  '/webmcp/:path*',
  '/writing/:path*',
  '/changelog/:path*',
  '/fix-log/:path*',
];
