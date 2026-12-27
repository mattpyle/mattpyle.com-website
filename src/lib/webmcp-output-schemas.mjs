import { APPEARANCES } from './appearance.mjs';

const string = Object.freeze({ type: 'string' });
const stringList = Object.freeze({ type: 'array', items: string });
const count = Object.freeze({ type: 'integer', minimum: 0 });

/**
 * @param {Record<string, object>} properties
 * @param {string[]} required
 */
function closedObject(properties, required = Object.keys(properties)) {
  return { type: 'object', properties, required, additionalProperties: false };
}

const namedLink = closedObject({ name: string, url: string, summary: string });

const post = closedObject(
  { title: string, url: string, date: string, updated: string, tags: stringList, description: string },
  ['title', 'url', 'date', 'tags', 'description']
);

const searchResult = closedObject(
  {
    type: { type: 'string', enum: ['writing', 'project', 'changelog', 'fix'] },
    title: string,
    url: string,
    snippet: string,
    status: string,
    significance: string,
  },
  ['type', 'title', 'url', 'snippet']
);

const guestbookEntry = closedObject({
  number: { type: 'integer', minimum: 1 },
  label: string,
  name: string,
  message: string,
  date: string,
  source: { type: 'string', enum: ['agent'] },
});

export const OUTPUT_SCHEMAS = Object.freeze({
  describe_site: closedObject({
    person: closedObject({ name: string, jobTitle: string, worksFor: string, url: string, sameAs: stringList }),
    site: closedObject({ name: string, url: string, description: string }),
    sections: { type: 'array', items: namedLink },
    pages: { type: 'array', items: namedLink },
  }),

  get_recent_writing: {
    type: 'object',
    oneOf: [
      closedObject({ posts: { type: 'array', items: post } }),
      closedObject({
        posts: { type: 'array', maxItems: 0 },
        unmatchedTag: string,
        publishedCount: count,
        availableTags: stringList,
        note: string,
      }),
    ],
  },

  search_content: {
    type: 'object',
    oneOf: [
      closedObject({ results: { type: 'array', items: searchResult } }),
      closedObject({ results: { type: 'array', maxItems: 0 }, note: string }),
      closedObject({
        results: { type: 'array', maxItems: 0 },
        query: string,
        corpus: closedObject({ writing: count, projects: count, changelog: count, fixes: count }),
        note: string,
      }),
    ],
  },

  set_appearance: closedObject({
    mode: { type: 'string', enum: [...APPEARANCES] },
    message: string,
  }),

  sign_guestbook: {
    type: 'object',
    oneOf: [
      closedObject(
        { ok: { type: 'boolean', const: true }, duplicate: { type: 'boolean', const: true }, entry: guestbookEntry, message: string },
        ['ok', 'entry', 'message']
      ),
      closedObject({ ok: { type: 'boolean', const: false }, error: string }),
    ],
  },

  list_related_sites: closedObject({
    ring: closedObject({ name: string, description: string }),
    sites: {
      type: 'array',
      items: closedObject(
        { name: string, url: { type: ['string', 'null'] }, description: string, status: string },
        ['name', 'description', 'status']
      ),
    },
  }),
});
