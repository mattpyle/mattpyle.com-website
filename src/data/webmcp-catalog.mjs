export const WEBMCP_VERIFIED = Object.freeze({ iso: '2026-08-02', chrome: '150.0.7871.187' });

export const ORIGIN_TRIAL_EXPIRY = '2027-03-30';

export const ORIGIN_TRIAL_RANGE = Object.freeze({
  first: 149,
  last: 162,
  source: 'https://chromestatus.com/feature/5117755740913664',
  read: '2026-12-09',
});

export const WEBMCP_PAGE_TOOLS = Object.freeze([
  Object.freeze({
    name: 'run_audit',
    page: '/audit/',
    kind: 'write',
    declaredBy: 'form attributes',
    returns:
      'Nothing directly: submitting the form posts the address and the browser lands on the ' +
      'rendered report at /audit/?url=<origin>, which also answers markdown when asked for it.',
    notes:
      'The same form a visitor uses, running the same audit through the same rate limiter and the ' +
      "same 45-second budget as this site's /mcp and /a2a surfaces. It fetches the address given, " +
      "about a dozen requests, obeying that site's robots.txt.",
  }),
]);

export const WEBMCP_TOOL_NOTES = Object.freeze({
  describe_site: Object.freeze({
    kind: 'read',
    returns: 'An object with person, site, sections, and pages.',
    example: Object.freeze({}),
  }),

  get_recent_writing: Object.freeze({
    kind: 'read',
    returns:
      'An object with posts: title, url, date, tags, description. If a tag matches nothing, ' +
      'posts is empty and the result adds a note, the unmatched tag, the unfiltered count, and the tags that do exist.',
    example: Object.freeze({ limit: 5 }),
  }),

  search_content: Object.freeze({
    kind: 'read',
    returns:
      'An object with results: type, title, url, snippet. A query that matches nothing returns ' +
      'an empty results with a note naming the query and the corpus that was searched.',
    example: Object.freeze({ query: 'webmcp' }),
  }),

  set_appearance: Object.freeze({
    kind: 'write',
    returns: 'An object with mode and message: the mode actually applied.',
    example: Object.freeze({ mode: 'retro' }),
    notes:
      "Writes to this browser's localStorage and nothing else. No server state, no other visitor.",
  }),

  sign_guestbook: Object.freeze({
    kind: 'write',
    returns:
      'An object with ok, the entry that was written, and a confirmation message naming its number. ' +
      'A repeated identical call adds duplicate: true and returns the existing entry, unwritten.',
    example: Object.freeze({
      name: 'an agent reading this page',
      message: 'Called the tool from the catalog to see what the badge looks like.',
    }),
    notes:
      "Writes to this browser's localStorage and nothing else. The entry is recorded as " +
      'agent-written and renders with a [SIGNED BY AGENT] badge in the guest book on the homepage. ' +
      'Safe to retry: a call whose name and message match the most recent entry is treated as a replay ' +
      'and does not write a second entry, because WebMCP clients replay call history.',
  }),

  list_related_sites: Object.freeze({
    kind: 'read',
    returns: 'An object with ring (name, description) and sites: name, url, description, status.',
    example: Object.freeze({}),
  }),
});
