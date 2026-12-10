import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test, expect, type APIRequestContext } from '@playwright/test';
import { readCollection } from '../../scripts/lib/content-frontmatter.mjs';
import { SITEWIDE_LASTMOD } from '../../src/data/sitemap-lastmod.mjs';

type Collection = 'writing' | 'changelog';

interface Entry {
  collection: Collection;
  slug: string;
  date: Date;
  updated: Date | null;
  publishedAt: Date | null;
}

interface Expected {
  published: Date;
  revised: Date | null;
  modified: Date | null;
}

export const SURFACES_WITHOUT_AN_UPDATED_DATE = [
  {
    surface: 'the rail on a post or changelog page, when updated equals date',
    reason: 'the rail shows "updated" only for a revision after the first day',
  },
  {
    surface: 'the changelog twin and the changelog block in llms-full.txt, when updated equals date',
    reason: 'a changelog entry always carries updated; it is a revision only when it differs from date (pull requests 1029 and 1033)',
  },
  {
    surface: 'an item in /rss.xml or /changelog/rss.xml',
    reason: 'an RSS 2.0 item has no modified-date element; the feed-wide lastBuildDate is the newest date across all items',
  },
  {
    surface: 'a changelog row in the A2A digest',
    reason: 'the digest lists changelog entries by ship day and publish time only',
  },
  {
    surface: 'the sitemap lastmod of a post or changelog entry',
    reason: `lastmod states one date, the later of the updated date and the sitewide floor ${SITEWIDE_LASTMOD}`,
  },
] as const;

const NO_UPDATED = Object.fromEntries(
  SURFACES_WITHOUT_AN_UPDATED_DATE.map(({ surface, reason }) => [surface, reason]),
) as Record<(typeof SURFACES_WITHOUT_AN_UPDATED_DATE)[number]['surface'], string>;

function parseSourceDate(value: unknown, where: string): Date {
  const text = String(value);
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T00:00:00.000Z` : text);
  if (Number.isNaN(date.getTime())) throw new Error(`${where}: unparseable date ${JSON.stringify(value)}`);
  return date;
}

function readEntries(collection: Collection): Entry[] {
  const dir = fileURLToPath(new URL(`../../src/content/${collection}/`, import.meta.url));
  return readCollection(dir)
    .filter(({ data }) => data.draft !== true)
    .map(({ slug, data }) => ({
      collection,
      slug,
      date: parseSourceDate(data.date, `${collection}/${slug} date`),
      updated: data.updated ? parseSourceDate(data.updated, `${collection}/${slug} updated`) : null,
      publishedAt: data.publishedAt ? parseSourceDate(data.publishedAt, `${collection}/${slug} publishedAt`) : null,
    }))
    .sort((a, b) => a.slug.localeCompare(b.slug));
}

const WRITING = readEntries('writing');
const CHANGELOG = readEntries('changelog');
const ENTRIES = [...WRITING, ...CHANGELOG];

function later(a: Date, b: Date): Date {
  return a.getTime() < b.getTime() ? b : a;
}

function expected(entry: Entry): Expected {
  const published = entry.publishedAt ?? entry.date;
  const revised =
    entry.collection === 'writing'
      ? entry.updated
      : entry.updated && entry.updated.getTime() !== entry.date.getTime()
        ? entry.updated
        : null;
  return { published, revised, modified: revised ? later(revised, published) : null };
}

function day(value: Date | string): string {
  return (typeof value === 'string' ? new Date(value) : value).toISOString().slice(0, 10);
}

function instant(value: string | undefined, where: string): string {
  if (value === undefined) throw new Error(`${where} is missing`);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`${where} is not a date: ${JSON.stringify(value)}`);
  return date.toISOString();
}

function railDates(html: string): string[] {
  const aside = html.match(/<aside[^>]*class="[^"]*(?:post-rail|changelog-rail)[^"]*"[\s\S]*?<\/aside>/);
  if (!aside) throw new Error('the page has no post or changelog rail');
  return [...aside[0].matchAll(/<time[^>]*datetime="([^"]+)"/g)].map((match) => match[1]);
}

function metaContent(html: string, property: string): string | undefined {
  return html.match(new RegExp(`<meta property="${property}" content="([^"]+)"`))?.[1];
}

function blogPosting(html: string): Record<string, string> {
  const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
  for (const [, json] of blocks) {
    const graph = JSON.parse(json)['@graph'] ?? [];
    const posting = graph.find((node: { '@type'?: string }) => node['@type'] === 'BlogPosting');
    if (posting) return posting;
  }
  throw new Error('the page has no BlogPosting in its JSON-LD');
}

function twinFrontmatter(markdown: string): Record<string, string> {
  const block = markdown.match(/^---\n([\s\S]*?)\n---\n/);
  if (!block) throw new Error('the twin has no frontmatter');
  return Object.fromEntries(
    block[1].split('\n').map((line) => {
      const at = line.indexOf(': ');
      return [line.slice(0, at), line.slice(at + 2)];
    }),
  );
}

function llmsFullBlock(text: string, entry: Entry): Record<string, string> {
  const block = text
    .split('\n### ')
    .find((part) => part.includes(`\nURL: `) && part.split('\n').some((line) => line.startsWith('URL: ') && line.endsWith(`/${entry.collection}/${entry.slug}/`)));
  if (!block) throw new Error(`llms-full.txt has no block for /${entry.collection}/${entry.slug}/`);
  const fields: Record<string, string> = {};
  const lines = block.split('\n');
  for (const line of lines.slice(lines.findIndex((text) => text.startsWith('URL: ')))) {
    if (line === '') break;
    const match = line.match(/^(Date|Updated|Published): (.+)$/);
    if (match) fields[match[1]] = match[2];
  }
  return fields;
}

function feedItem(xml: string, entry: Entry): string {
  const item = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)]
    .map((match) => match[1])
    .find((body) => body.includes(`/${entry.collection}/${entry.slug}/</link>`));
  if (!item) throw new Error(`the feed has no item for /${entry.collection}/${entry.slug}/`);
  return item;
}

function sitemapLastmod(xml: string, entry: Entry): string {
  const match = xml.match(
    new RegExp(`<url><loc>[^<]*/${entry.collection}/${entry.slug}/</loc><lastmod>([^<]+)</lastmod>`),
  );
  if (!match) throw new Error(`the sitemap has no lastmod for /${entry.collection}/${entry.slug}/`);
  return match[1];
}

function expectNotBefore(modified: string | undefined, published: string | undefined, where: string) {
  if (modified === undefined || published === undefined) return;
  expect(new Date(modified).getTime(), `${where}: modified ${modified} is before published ${published}`).toBeGreaterThanOrEqual(
    new Date(published).getTime(),
  );
}

const cache = new Map<string, Promise<string>>();

function fetchText(request: APIRequestContext, path: string): Promise<string> {
  if (!cache.has(path)) {
    cache.set(
      path,
      request.get(path).then(async (response) => {
        if (!response.ok()) throw new Error(`GET ${path} returned ${response.status()}`);
        return response.text();
      }),
    );
  }
  return cache.get(path)!;
}

function sitemapSlugs(xml: string, collection: Collection): string[] {
  return [...xml.matchAll(new RegExp(`<loc>[^<]*/${collection}/([^/<]+)/</loc>`, 'g'))]
    .map((match) => decodeURIComponent(match[1]))
    .filter((slug) => !/^\d+$/.test(slug))
    .sort();
}

function llmsFullSlugs(text: string, collection: Collection): string[] {
  return [...text.matchAll(new RegExp(`^URL: \\S+/${collection}/([^/\\s]+)/$`, 'gm'))].map((match) => match[1]).sort();
}

test('the post and changelog lists are not empty', () => {
  expect(WRITING.length, 'no published post was found').toBeGreaterThan(0);
  expect(CHANGELOG.length, 'no published changelog entry was found').toBeGreaterThan(0);
});

test('the entry lists are the entries the sitemap and llms-full.txt publish', async ({ request }) => {
  const sitemap = await fetchText(request, '/sitemap-0.xml');
  const llmsFull = await fetchText(request, '/llms-full.txt');
  for (const [collection, entries] of [['writing', WRITING], ['changelog', CHANGELOG]] as const) {
    const slugs = entries.map(({ slug }) => slug).sort();
    expect(sitemapSlugs(sitemap, collection), `${collection} in the sitemap`).toEqual(slugs);
    expect(llmsFullSlugs(llmsFull, collection), `${collection} in llms-full.txt`).toEqual(slugs);
  }
});

test('the A2A digest states the dates of each post and no changelog updated date', () => {
  const digest = JSON.parse(
    readFileSync(fileURLToPath(new URL('../../src/data/a2a-digest.json', import.meta.url)), 'utf8'),
  );
  const posts: Record<string, string>[] = digest.writing ?? [];
  expect(posts.map(({ url }) => url.replace(/\/$/, '').split('/').at(-1)).sort()).toEqual(WRITING.map(({ slug }) => slug));
  for (const entry of WRITING) {
    const post = posts.find(({ url }) => url.endsWith(`/writing/${entry.slug}/`))!;
    expect(instant(post.date, `digest ${entry.slug} date`)).toBe(entry.date.toISOString());
    if (entry.updated) expect(instant(post.updated, `digest ${entry.slug} updated`)).toBe(later(entry.updated, entry.date).toISOString());
    else expect(post.updated).toBeUndefined();
  }
  const rows: Record<string, unknown>[] = digest.changelog ?? [];
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) {
    expect(row, NO_UPDATED['a changelog row in the A2A digest']).not.toHaveProperty('updated');
  }
});

for (const entry of ENTRIES) {
  const path = `/${entry.collection}/${entry.slug}`;
  const want = expected(entry);
  const publishedIso = want.published.toISOString();
  const modifiedIso = want.modified?.toISOString();

  test.describe(`dates of ${path}`, () => {
    test('the page rail states the date and the revision day', async ({ request }) => {
      const times = railDates(await fetchText(request, `${path}/`));
      expect(day(times[0]), 'the rail date').toBe(day(entry.date));
      const showsRevision = entry.updated !== null && entry.updated.getTime() !== entry.date.getTime();
      if (showsRevision) {
        expect(times, 'the rail updated date').toHaveLength(2);
        expect(day(times[1])).toBe(day(entry.updated!));
      } else {
        expect(times, NO_UPDATED['the rail on a post or changelog page, when updated equals date']).toHaveLength(1);
      }
    });

    test('the page JSON-LD and meta tags state the published and modified instants', async ({ request }) => {
      const html = await fetchText(request, `${path}/`);
      const posting = blogPosting(html);
      expectNotBefore(posting.dateModified, posting.datePublished, 'JSON-LD');
      expectNotBefore(metaContent(html, 'article:modified_time'), metaContent(html, 'article:published_time'), 'meta');
      expect(instant(posting.datePublished, 'JSON-LD datePublished')).toBe(publishedIso);
      expect(instant(posting.dateModified, 'JSON-LD dateModified')).toBe(modifiedIso ?? publishedIso);
      expect(instant(metaContent(html, 'article:published_time'), 'article:published_time')).toBe(publishedIso);
      const modifiedMeta = metaContent(html, 'article:modified_time');
      if (modifiedIso) expect(instant(modifiedMeta, 'article:modified_time')).toBe(modifiedIso);
      else expect(modifiedMeta, 'article:modified_time without a revision').toBeUndefined();
    });

    test('the markdown twin states the same instants', async ({ request }) => {
      const fields = twinFrontmatter(await fetchText(request, `${path}.md`));
      expectNotBefore(fields.dateModified, fields.datePublished, 'twin');
      expect(instant(fields.datePublished, 'twin datePublished')).toBe(publishedIso);
      if (entry.collection === 'changelog') {
        expect(instant(fields.dateShipped, 'twin dateShipped')).toBe(entry.date.toISOString());
      }
      if (modifiedIso) expect(instant(fields.dateModified, 'twin dateModified')).toBe(modifiedIso);
      else
        expect(
          fields.dateModified,
          NO_UPDATED['the changelog twin and the changelog block in llms-full.txt, when updated equals date'],
        ).toBeUndefined();
    });

    test('the llms-full.txt block states the same days', async ({ request }) => {
      const fields = llmsFullBlock(await fetchText(request, '/llms-full.txt'), entry);
      expect(fields.Date, 'Date:').toBe(day(entry.date));
      if (want.revised) expect(fields.Updated, 'Updated:').toBe(day(want.revised));
      else
        expect(
          fields.Updated,
          NO_UPDATED['the changelog twin and the changelog block in llms-full.txt, when updated equals date'],
        ).toBeUndefined();
      if (entry.publishedAt) expect(instant(fields.Published, 'Published:')).toBe(entry.publishedAt.toISOString());
      else expect(fields.Published, 'Published: without publishedAt').toBeUndefined();
    });

    test('the feed item states the publish day and no updated date', async ({ request }) => {
      const feed = await fetchText(request, entry.collection === 'writing' ? '/rss.xml' : '/changelog/rss.xml');
      const item = feedItem(feed, entry);
      const pubDate = item.match(/<pubDate>([^<]+)<\/pubDate>/)?.[1];
      if (entry.publishedAt) expect(instant(pubDate, 'pubDate')).toBe(entry.publishedAt.toISOString());
      else expect(day(instant(pubDate, 'pubDate'))).toBe(day(entry.date));
      expect(item, NO_UPDATED['an item in /rss.xml or /changelog/rss.xml']).not.toMatch(/<(?:atom:)?updated>/);
    });

    test('the sitemap lastmod is the updated day, floored at the sitewide date', async ({ request }) => {
      const lastmod = sitemapLastmod(await fetchText(request, '/sitemap-0.xml'), entry);
      const source = day(entry.updated ?? entry.date);
      const floored = source < SITEWIDE_LASTMOD ? SITEWIDE_LASTMOD : source;
      expect(day(instant(lastmod, 'lastmod')), NO_UPDATED['the sitemap lastmod of a post or changelog entry']).toBe(floored);
    });

    test('the WebMCP index states the same instants', async ({ request }) => {
      const index = JSON.parse(await fetchText(request, '/webmcp/index.json'));
      const row = (index[entry.collection] as { slug: string; [key: string]: string }[]).find(
        ({ slug }) => slug === entry.slug,
      );
      expect(row, `/webmcp/index.json ${entry.collection} row`).toBeTruthy();
      expect(instant(row!.date, 'index date')).toBe(entry.date.toISOString());
      if (entry.publishedAt) expect(instant(row!.publishedAt, 'index publishedAt')).toBe(entry.publishedAt.toISOString());
      if (entry.updated) {
        expect(instant(row!.updated, 'index updated')).toBe(later(entry.updated, want.published).toISOString());
      } else {
        expect(row!.updated, 'index updated without an updated date').toBeUndefined();
      }
    });
  });
}
