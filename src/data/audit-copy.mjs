/**
 * Every word the /audit page says in its own voice, from
 * docs/projects/audit-page/content-inventory.md.
 *
 * One file rather than strings inline in the template, for one reason: it is what makes "the page
 * says exactly what the inventory says" a check rather than a promise. tests/audit-page.test.mjs
 * renders the page's copy against this module and fails on a string the template invented, and the
 * ids below are the inventory's ids, so a row in that document and a key here are the same thing.
 *
 * WHAT IS NOT HERE. Everything a run contributes — check titles, observed lines, fixes, evidence,
 * notes — comes off the result document and is never written by hand; the inventory says so and
 * src/lib/audit-report.mjs is where it is shaped. The group labels and summaries are the third
 * case: they are Steward's own words, and src/lib/audit-report.mjs holds them beside the arithmetic
 * that uses them rather than duplicating them here.
 *
 * `[origin]`, `[time]` and `[n]` in the inventory are values the server fills in. Where a string is
 * whole, it is a constant; where it takes a value, it is a function of that value, so a template
 * can never assemble one of these sentences a second, different way.
 */

/** The constant H1. The origin is an h2 beneath it on a report (bundle departure 1). */
export const PAGE_TITLE = 'Audit a site';

/** The hero statement under the H1 (Matt, 2026-09-05), in place of the bundle's prose lede. */
export const PAGE_STATEMENT = 'Paste an address. See how ready a site is for AI agents.';

/**
 * What the page calls itself to a machine: the `<title>` and the meta description.
 *
 * Here rather than in the route since 2026-09-06, because the markdown twin says the same two
 * things in its frontmatter. Two representations of one URL describing themselves differently is
 * the exact defect this module exists to make impossible.
 */
export const PAGE_SEO_TITLE = 'Audit a site for AI agent readiness';
export const PAGE_DESCRIPTION =
  'Paste a website address and read an agent-readiness audit in the browser: robots.txt and its ' +
  'AI-agent rules, the sitemap, llms.txt, agents.md, the well-known discovery documents, and ' +
  'whether the pages serve markdown when asked for it.';

/**
 * The line the markdown twin prints for an address it has no report for.
 *
 * Not in the content inventory: the HTML page answers this state with the form and the address in
 * the field and no message at all (Matt, 2026-09-05), and a markdown reader has no field to read
 * it out of. So it is named, and nothing more — no retention period, no expiry, nothing about
 * other callers' runs, which is decision 9 held in the representation that cannot show a form.
 */
export const MARKDOWN_NO_REPORT = (address) => `No stored report for ${address}.`;

export const FORM = {
  label: 'Website address',
  placeholder: 'example.com',
  button: 'Run the audit',
  /** The script swaps to this while the request is in flight. Build 2 ships that script. */
  running: 'Running…',
  runningStatus: (origin) => `Auditing ${origin}. This takes a few seconds.`,
  note: 'About a dozen requests to the site, obeying its robots.txt.',
  noteLink: 'What one audit does',
};

/**
 * What the form says to an agent, as opposed to what it says to a visitor.
 *
 * The two declarative WebMCP attributes on the address form (`toolname`, `tooldescription`) and
 * the one on its input (`toolparamdescription`). Not in the content inventory, because nothing
 * here is rendered: this is the description an agentic browser reads in a tool list, and it is in
 * this module for the same reason every visible string is — so it is one sentence in one place,
 * checked by tests/webmcp-catalog.test.mjs against what /webmcp says the site declares.
 *
 * The description says what the tool DOES rather than what the page is, because a tool list is
 * read out of context: "run an agent-readiness audit" is actionable in a list of forty tools and
 * "the audit page" is not.
 */
export const TOOL = {
  name: 'run_audit',
  description:
    'Run an agent-readiness audit of a website and show the report: robots.txt and its AI-agent ' +
    'rules, the sitemap, llms.txt, agents.md, the well-known discovery documents, and whether the ' +
    'site serves markdown when asked for it. About a dozen requests to the site, obeying its robots.txt.',
  param: 'The website address to audit, for example example.com or https://example.com.',
};

export const REPORT = {
  ran: (date, time) => `Run ${date} at ${time} UTC`,
  took: (requests, seconds) => `${requests} requests in ${seconds} seconds`,
  rerun: 'Run again',
  summary: (passed, total) => `${passed} of ${total} applicable checks passed`,
};

export const COUNTS = {
  checked: 'Checked',
  passed: 'Passed',
  failed: 'Failed',
  na: 'N/A',
};

export const SECTIONS = {
  checks: 'What the audit checks',
  fixes: 'Fixes, most important first',
  fixesNone: 'Nothing failed. Every applicable check passed.',
  fixesNoneUnjudged: (count) =>
    `Nothing failed. ${count} ${count === 1 ? 'check' : 'checks'} could not be judged.`,
  fixObserved: 'What was found:',
  fixDo: 'Fix:',
  evidence: (count) => `Evidence (${count})`,
  allChecks: 'Every check',
  allChecksCaption: 'All checks the run made, in the order they were run, whatever the verdict.',
  notes: 'Notes on the run',
};

/**
 * The agent block.
 *
 * `markdown` was deliberately absent through build 1, because the twin did not exist and the
 * sentence would have been false on the one page that cannot afford a false claim: an
 * agent-readiness report. src/pages/audit.md.ts shipped it on 2026-09-06 and the line is true now,
 * which is why it renders. It is the same claim the audit's own `markdown-negotiation-*` checks
 * make about somebody else's site, made about this one.
 */
export const AGENT = {
  heading: 'The same report, for an agent',
  mcp: (origin) =>
    `MCP: call audit_site on https://www.mattpyle.com/mcp with { "url": "${origin}" }.`,
  a2a: (origin) => `A2A: send "audit ${origin}" to https://www.mattpyle.com/a2a.`,
  markdown: 'This page answers markdown when asked for it.',
};

export const FOOTER = {
  generated: (name, version, date, time) => `Generated by ${name} ${version} at ${date} ${time} UTC.`,
};

/**
 * The four failure states, each a title and a body, and each with the status code it answers with.
 *
 * The status code is here rather than in the route because it is part of what the state *is*: a
 * refused address is a 400 whether it was reached from a form or from a link, and keeping the pair
 * together is what stops the page and the header disagreeing about what happened.
 *
 * Title and body both take the same `{ origin, time }` bag rather than positional arguments, so a
 * caller never has to know which of the two a given state happens to name.
 */
export const ERRORS = {
  'rate-limited': {
    status: 429,
    title: () => 'Too many audits for now',
    body: ({ time }) => `Try again after ${time}.`,
  },
  'bad-address': {
    status: 400,
    title: () => 'That address cannot be audited',
    body: () => 'Enter a public website address, such as example.com.',
  },
  refused: {
    status: 502,
    title: ({ origin }) => `${origin} did not answer`,
    body: () => 'The site refused the audit or could not be reached. Nothing was checked.',
  },
  timeout: {
    status: 504,
    title: () => 'The audit ran out of time',
    body: ({ origin }) => `${origin} answered too slowly to finish. Try again later.`,
  },
};

/**
 * The four error states as the template reads them: title and body already resolved.
 *
 * @param {'rate-limited' | 'bad-address' | 'refused' | 'timeout'} kind
 * @param {{ origin?: string, time?: string }} values
 */
export function errorView(kind, values = {}) {
  const spec = ERRORS[kind];
  const bag = { origin: values.origin ?? '', time: values.time ?? '' };
  return { kind, status: spec.status, title: spec.title(bag), body: spec.body(bag) };
}
