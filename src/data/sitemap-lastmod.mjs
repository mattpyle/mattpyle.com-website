import scorecardRuns from './scorecard-runs.json' with { type: 'json' };
import { WEBMCP_VERIFIED } from './webmcp-catalog.mjs';

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const SITEWIDE_LASTMOD = '2026-07-15';

/** @param {string} iso */
export function formatVerifiedLabel(iso) {
  return new Intl.DateTimeFormat('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${iso}T00:00:00.000Z`));
}

const SCORECARD_VERIFIED_ISO = scorecardRuns[0].iso;

export const SCORECARD_VERIFIED = Object.freeze({
  iso: SCORECARD_VERIFIED_ISO,
  label: formatVerifiedLabel(SCORECARD_VERIFIED_ISO),
});

export const STATIC_ROUTE_LASTMOD = Object.freeze({
  '/': '2026-10-02',
  '/about/': '2026-10-02',
  '/activity/': '2026-08-22',
  '/argus/': '2026-12-19',
  '/audit/': '2026-09-06',
  '/projects/': '2026-10-17',
  '/changelog/': '2026-07-17',
  '/fix-log/': '2026-11-11',
  '/scorecard/': '2026-07-18',
  '/steward/': '2026-11-26',
  '/webmcp/': '2026-07-24',
  '/writing/': '2026-07-15',
});

export const ON_DEMAND_PAGES = Object.freeze(['/activity/', '/audit/']);

/** @param {...(string | undefined)} dates */
export function latestDate(...dates) {
  const presentDates = dates.filter((date) => date !== undefined);
  for (const date of presentDates) {
    if (!DATE_PATTERN.test(date)) {
      throw new TypeError(`Sitemap lastmod must use YYYY-MM-DD; received ${JSON.stringify(date)}`);
    }
    if (new Date(`${date}T00:00:00.000Z`).toISOString().slice(0, 10) !== date) {
      throw new TypeError(`Sitemap lastmod must be a valid calendar date; received ${JSON.stringify(date)}`);
    }
  }
  return presentDates.sort().at(-1);
}

/** @param {string} pathname */
export function resolveStaticLastmod(pathname) {
  const routeDate = STATIC_ROUTE_LASTMOD[pathname];
  return routeDate ? latestDate(SITEWIDE_LASTMOD, routeDate) : undefined;
}

/**
 * @param {string} pathname
 * @param {Map<string, { draft: boolean, lastmod: string }>} writingMetadata
 * @param {Map<string, { draft: boolean, lastmod: string }>} [changelogMetadata]
 * @param {Map<string, { draft: boolean, lastmod: string }>} [fixMetadata]
 */
export function resolveSitemapLastmod(pathname, writingMetadata, changelogMetadata, fixMetadata) {
  if (pathname === '/writing/') {
    const publishedDates = [...writingMetadata.values()]
      .filter(({ draft }) => !draft)
      .map(({ lastmod }) => lastmod);
    return latestDate(resolveStaticLastmod(pathname), ...publishedDates);
  }

  if (pathname.startsWith('/writing/')) {
    const slug = decodeURIComponent(pathname.slice('/writing/'.length).replace(/\/$/, ''));
    const entry = writingMetadata.get(slug);
    return entry && !entry.draft
      ? latestDate(SITEWIDE_LASTMOD, entry.lastmod)
      : undefined;
  }

  if (pathname === '/changelog/') {
    const publishedDates = [...(changelogMetadata?.values() ?? [])]
      .filter(({ draft }) => !draft)
      .map(({ lastmod }) => lastmod);
    return latestDate(resolveStaticLastmod(pathname), ...publishedDates);
  }

  if (pathname.startsWith('/changelog/')) {
    const slug = decodeURIComponent(pathname.slice('/changelog/'.length).replace(/\/$/, ''));
    const entry = changelogMetadata?.get(slug);
    return entry && !entry.draft
      ? latestDate(SITEWIDE_LASTMOD, entry.lastmod)
      : undefined;
  }

  if (pathname === '/fix-log/') {
    const dates = [...(fixMetadata?.values() ?? [])].map(({ lastmod }) => lastmod);
    return latestDate(resolveStaticLastmod(pathname), ...dates);
  }

  if (pathname.startsWith('/fix-log/')) {
    const slug = decodeURIComponent(pathname.slice('/fix-log/'.length).replace(/\/$/, ''));
    const entry = fixMetadata?.get(slug);
    return entry ? latestDate(SITEWIDE_LASTMOD, entry.lastmod) : undefined;
  }

  if (pathname === '/scorecard/') {
    return latestDate(resolveStaticLastmod(pathname), SCORECARD_VERIFIED.iso);
  }

  if (pathname === '/webmcp/') {
    return latestDate(resolveStaticLastmod(pathname), WEBMCP_VERIFIED.iso);
  }

  return resolveStaticLastmod(pathname);
}
