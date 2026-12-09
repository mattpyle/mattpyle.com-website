export const SITE_NAME = 'Matt Pyle';

export const SITE_MAKER_LINE = 'Growth marketer and hobbyist builder.';

export const SITE_ROLE_LINE = 'Director of Growth at Temporal Technologies.';

export const SITE_DESCRIPTION = `${SITE_MAKER_LINE} ${SITE_ROLE_LINE}`;

/**
 * @param {string} base
 */
export function sitePerson(base) {
  return {
    name: 'Matt Pyle',
    jobTitle: 'Director of Growth',
    worksFor: 'Temporal Technologies',
    url: `${base}/`,
    sameAs: ['https://github.com/mattpyle', 'https://linkedin.com/in/matt-pyle'],
  };
}

/**
 * @param {string} base
 */
export function siteSections(base) {
  return [
    { name: 'Home', url: `${base}/`, summary: 'Name, tagline, and the latest writing, projects, scorecard and changelog.' },
    { name: 'Writing', url: `${base}/writing/`, summary: 'All writing.' },
    { name: 'Projects', url: `${base}/projects/`, summary: 'Side projects.' },
    {
      name: 'Changelog',
      url: `${base}/changelog/`,
      summary: 'Reverse-chronological log of what has shipped on this site.',
    },
    {
      name: 'Scorecard',
      url: `${base}/scorecard/`,
      summary: 'Latest verified accessibility, performance, SEO, and agentic browsing scores.',
    },
    {
      name: 'Activity',
      url: `${base}/activity/`,
      summary: 'Agent traffic to this site: agent-surface fetches and pages served as Markdown, counted per UTC hour.',
    },
    { name: 'About', url: `${base}/about/`, summary: 'Full bio, interests, contact links.' },
  ];
}

/**
 * @param {string} base
 */
export function sitePages(base) {
  return [
    {
      name: 'WebMCP',
      url: `${base}/webmcp/`,
      summary: 'The WebMCP tools this site registers for in-browser AI agents, what they return, and how to test them.',
    },
    {
      name: 'Steward',
      url: `${base}/steward/`,
      summary: 'The agent-readiness auditor this site runs, the identity it arrives under in your logs, how to refuse it, and how to run an audit yourself.',
    },
    {
      name: 'Audit',
      url: `${base}/audit/`,
      summary: "A form that runs Steward's fast agent-readiness audit on a site you name and shows the report in the page.",
    },
    {
      name: 'Fix log',
      url: `${base}/fix-log/`,
      summary: 'Problems on this site that its agents found, and the fixes they made, each with a before and an after.',
    },
  ];
}
