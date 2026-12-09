import rss from '@astrojs/rss';
import type { APIContext } from 'astro';
import { getCollection } from 'astro:content';
import { compareChangelogEntries } from '../../lib/changelog-order';
import { dateOnlyToFeedInstant, lastBuildDateElement } from '../../lib/feed-build-date.mjs';
import { escapeHtml } from '../../lib/feed-text.mjs';

export async function GET(context: APIContext) {
  const entries = (await getCollection('changelog', ({ data }) => !data.draft)).sort(
    compareChangelogEntries
  );

  return rss({
    title: 'Matt Pyle — Changelog',
    description:
      'What shipped on mattpyle.com. Features, experiments, content and infrastructure changes on a personal site used as a testbed for agent-ready web standards.',
    site: new URL('/changelog/', context.site),
    items: entries.map((entry) => ({
      title: entry.data.title,
      description: escapeHtml(entry.data.summary),
      pubDate: entry.data.publishedAt ?? dateOnlyToFeedInstant(entry.data.date),
      link: `/changelog/${entry.id}/`,
      categories: [entry.data.type],
    })),
    xmlns: { atom: 'http://www.w3.org/2005/Atom' },
    customData: `<language>en-us</language>${lastBuildDateElement(
      entries.flatMap((entry) => [
        entry.data.publishedAt,
        dateOnlyToFeedInstant(entry.data.date),
        dateOnlyToFeedInstant(entry.data.updated),
      ])
    )}<atom:link href="${new URL('/changelog/rss.xml', context.site)}" rel="self" type="application/rss+xml"/>`,
  });
}
