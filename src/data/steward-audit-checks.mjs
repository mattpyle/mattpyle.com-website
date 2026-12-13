export const STEWARD_FAST_CHECKS = [
  {
    id: 'robots-txt',
    title: 'robots.txt exists and parses',
    category: 'crawlability',
    severity: 'medium',
    plain: 'There is a robots.txt, it is served as text, and its groups and rules parse.',
  },
  {
    id: 'robots-ai-agents',
    title: 'robots.txt lets user-triggered AI agents read the site',
    category: 'crawlability',
    severity: 'high',
    plain:
      'The rules do not block the agents a person points at the site on purpose, which is a different question from whether they block training crawlers.',
  },
  {
    id: 'content-signals',
    title: 'Content Signals preferences are declared',
    category: 'crawlability',
    severity: 'low',
    plain:
      'The site states what its content may be used for, in robots.txt or in a response header, rather than leaving it to be assumed.',
  },
  {
    id: 'sitemap',
    title: 'A sitemap is declared in robots.txt and fetchable',
    category: 'crawlability',
    severity: 'high',
    plain: 'robots.txt names a sitemap, and the sitemap at that URL is fetchable and parses.',
  },
  {
    id: 'llms-txt',
    title: 'llms.txt exists and follows the spec',
    category: 'discovery',
    severity: 'medium',
    plain: 'There is an llms.txt and it is the format the convention describes, not an HTML page under that name.',
  },
  {
    id: 'llms-txt-links',
    title: 'The links in llms.txt resolve',
    category: 'discovery',
    severity: 'medium',
    plain: 'A sample of the URLs llms.txt points at are fetched, and they answer.',
  },
  {
    id: 'llms-txt-list-items',
    title: 'Every llms.txt list item leads with a markdown link',
    category: 'discovery',
    severity: 'low',
    plain: 'Each list item starts with a link, so a parser can read the file as a list of URLs rather than as prose.',
  },
  {
    id: 'agents-md',
    title: 'agents.md exists and is markdown',
    category: 'discovery',
    severity: 'medium',
    plain: 'There is an agents.md brief, and it comes back as markdown rather than as a rendered page.',
  },
  {
    id: 'mcp-discovery',
    title: 'An MCP server is discoverable from the domain',
    category: 'discovery',
    severity: 'low',
    plain:
      'If the site has an MCP server, /.well-known/ai-catalog.json names its server card and the card answers, so an agent can find it from the domain alone. Nothing to fix if there is no server.',
  },
  {
    id: 'a2a-agent-card',
    title: 'An A2A agent card is published',
    category: 'discovery',
    severity: 'low',
    plain: 'An A2A agent card is served at one of the two well-known paths, and it is JSON.',
  },
  {
    id: 'markdown-negotiation-home',
    title: 'The homepage serves markdown when asked for it',
    category: 'content-access',
    severity: 'high',
    plain:
      'A request for the homepage with `Accept: text/markdown` returns markdown, not HTML with a markdown content type.',
  },
  {
    id: 'markdown-negotiation-content',
    title: 'A content page serves markdown when asked for it',
    category: 'content-access',
    severity: 'high',
    plain:
      'The same question against a real content page, taken from the site’s own sitemap rather than guessed.',
  },
  {
    id: 'reading-budget-home',
    title: "The homepage's first 8,000 characters are measured for content share",
    category: 'content-access',
    severity: 'medium',
    plain:
      'How much of the first 8,000 characters an agent reads is the page’s own content rather than navigation, as text and as markdown. A figure, not a verdict: the study it follows gives no target.',
  },
  {
    id: 'reading-budget-content',
    title: "A content page's first 8,000 characters are measured for content share",
    category: 'content-access',
    severity: 'medium',
    plain:
      'The same measurement on the sitemap-named content page. Give the audit a page URL and it measures that page too.',
  },
  {
    id: 'link-headers',
    title: 'The homepage advertises its alternates in a Link header',
    category: 'content-access',
    severity: 'low',
    plain: 'The homepage points at its own machine-readable alternates in a `Link` header, where a client sees them before parsing anything.',
  },
];

export const STEWARD_CHECK_CATEGORIES = [
  { id: 'crawlability', label: 'Crawlability', summary: 'What the site says an agent may do.' },
  { id: 'discovery', label: 'Discovery', summary: 'What an agent can find without being told where to look.' },
  { id: 'content-access', label: 'Content access', summary: 'Whether the content comes back in a form a model can read.' },
];
