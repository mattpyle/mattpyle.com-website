import { countWord } from '../lib/count-words.mjs';
import { FIX_LOG } from '../lib/fix-log-name.ts';
import { createTools } from '../lib/webmcp-tools.mjs';
import { GITHUB_URL, LINKEDIN_URL } from './profile-links.mjs';

export const SITE_NAME = 'Matt Pyle';

export const SITE_MAKER_LINE = 'Growth marketer and hobbyist builder.';

export const SITE_ROLE_LINE = 'Director of Growth at Temporal Technologies.';

export const SITE_DESCRIPTION = `${SITE_MAKER_LINE} ${SITE_ROLE_LINE}`;

const WEBMCP_TOOLS = createTools(() => Promise.reject(new Error('no index while describing the tools')));
const WEBMCP_READ_COUNT = WEBMCP_TOOLS.filter((tool) => tool.annotations?.readOnlyHint === true).length;

/**
 * @typedef {{ path: string, text: string }} SiteChild
 * @typedef {{ name: string, url: string, summary: string, detail?: string, children?: SiteChild[] }} SiteRecord
 * @typedef {{ name: string, url: string, summary: string }} SiteSummary
 */

/**
 * @param {string} base
 */
export function sitePerson(base) {
  return {
    name: SITE_NAME,
    jobTitle: 'Director of Growth',
    worksFor: 'Temporal Technologies',
    url: `${base}/`,
    sameAs: [GITHUB_URL, LINKEDIN_URL],
  };
}

/** @param {URL | undefined} site */
export function personIdFor(site) {
  return `${new URL('/', site).toString()}#person`;
}

/**
 * @param {SiteRecord} record
 * @returns {SiteSummary}
 */
export function siteSummary({ name, url, summary }) {
  return { name, url, summary };
}

/**
 * @param {string} base
 * @returns {SiteRecord[]}
 */
export function siteSectionRecords(base) {
  return [
    {
      name: 'Home',
      url: `${base}/`,
      summary: 'Name, tagline, and the latest writing, projects, agent surfaces with the scorecard, and changelog.',
    },
    {
      name: 'Writing',
      url: `${base}/writing/`,
      summary: 'All writing.',
      detail:
        'An Astro content collection at `src/content/writing/`. Each post has a title, publish date, tags, and a short description. Draft posts are excluded from all public routes, the sitemap, and these text feeds.',
      children: [
        {
          path: '/writing/<slug>',
          text: 'Individual article pages. Each has a hand-authored raw-markdown variant at `/writing/<slug>.md` (`Content-Type: text/markdown`, YAML frontmatter with title/author/datePublished/description/canonical/source) — prefer this over scraping the HTML.',
        },
      ],
    },
    {
      name: 'Projects',
      url: `${base}/projects/`,
      summary: 'Side projects.',
      detail:
        'An Astro content collection at `src/content/projects/`, each with a status of `live`, `in-progress`, or `archived`, plus optional links to GitHub and a live demo. It was published at `/builds` until 2026-08-20; every old URL, including `/builds.md`, now 301s to its `/projects` equivalent.',
    },
    {
      name: 'Changelog',
      url: `${base}/changelog/`,
      summary: 'Reverse-chronological log of what has shipped on this site.',
      detail:
        'Curated, as an Astro content collection at `src/content/changelog/`. Each entry has a title, summary, date, tags, a `type` (launch/feature/content/infra/experiment), and a `significance` (major/minor/patch).',
      children: [
        {
          path: '/changelog/<slug>',
          text: 'Individual changelog entry pages, with the full write-up. Each has a hand-authored raw-markdown variant at `/changelog/<slug>.md` — prefer this over scraping the HTML.',
        },
      ],
    },
    {
      name: 'Scorecard',
      url: `${base}/scorecard/`,
      summary: 'Latest verified accessibility, performance, SEO, and agentic browsing scores.',
      detail: 'The scores come from a nightly automated audit run, and are also at `/scorecard.json`.',
    },
    {
      name: 'Activity',
      url: `${base}/activity/`,
      summary: 'Agent traffic to this site: agent-surface fetches and pages served as Markdown, counted per UTC hour.',
      detail:
        'The same counts are at `/activity.json`. Since 17 Oct 2026 each bot row carries a verification state: `signed` (a Web Bot Auth signature verified against the key its `Signature-Agent` URL publishes) or `self-reported` (the user agent alone). Responses for `/llms.txt` carry an `Accept-Signature` header naming the signature this site would like to see.',
    },
    { name: 'About', url: `${base}/about/`, summary: 'Full bio, interests, contact links.' },
  ];
}

/**
 * @param {string} base
 * @returns {SiteRecord[]}
 */
export function sitePageRecords(base) {
  return [
    {
      name: 'WebMCP',
      url: `${base}/webmcp/`,
      summary: `The ${countWord(WEBMCP_TOOLS.length)} WebMCP tools this site registers for in-browser AI agents (${countWord(WEBMCP_READ_COUNT)} read, ${countWord(WEBMCP_TOOLS.length - WEBMCP_READ_COUNT)} write), what they return, and how to test them.`,
      detail: 'Each tool is covered in full there, down to how an agent calls it, beside the dated state of the standard.',
    },
    {
      name: 'Steward',
      url: `${base}/steward/`,
      summary:
        'The agent-readiness auditor this site runs, the identity it arrives under in your logs, how to refuse it, and how to run an audit yourself.',
      detail:
        'Steward is also the editorial agent that publishes this site, and the page sets out what an audit checks and what one costs the site it visits.',
    },
    {
      name: 'Argus',
      url: `${base}/argus/`,
      summary:
        'The site inspector this site runs: the User-Agent its scripted requests carry, what it requests and leaves alone, and how to refuse it.',
    },
    {
      name: 'Audit',
      url: `${base}/audit/`,
      summary: "A form that runs Steward's fast agent-readiness audit on a site you name and shows the report in the page.",
      detail: 'The same checks as `audit_site` on the MCP endpoint, with no client to set up.',
    },
    {
      name: FIX_LOG.name,
      url: `${base}${FIX_LOG.path}`,
      summary: FIX_LOG.description,
      detail: 'Each fix is at `/fix-log/<slug>`, with a raw-markdown variant at `/fix-log/<slug>.md`.',
    },
  ];
}

/**
 * @param {string} base
 */
export function siteSections(base) {
  return siteSectionRecords(base).map(siteSummary);
}

/**
 * @param {string} base
 */
export function sitePages(base) {
  return sitePageRecords(base).map(siteSummary);
}

/**
 * @param {string} base
 */
export function siteRecords(base) {
  return [...siteSectionRecords(base), ...sitePageRecords(base)];
}
