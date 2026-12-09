import rss from '@astrojs/rss';
import type { APIContext } from 'astro';
import { getCollection } from 'astro:content';
import { dateOnlyToFeedInstant, lastBuildDateElement } from '../lib/feed-build-date.mjs';
import { escapeHtml } from '../lib/feed-text.mjs';

export async function GET(context: APIContext) {
  const articles = (await getCollection('writing', ({ data }) => !data.draft)).sort(
    (a, b) => b.data.date.getTime() - a.data.date.getTime()
  );

  return rss({
    title: 'Matt Pyle — Writing',
    description:
      'Growth marketer and hobbyist builder. Director of Growth at Temporal Technologies. Writing on agent-ready websites, accessibility, and agent-led growth.',
    site: new URL('/writing/', context.site),
    items: articles.map((article) => ({
      title: article.data.title,
      description: escapeHtml(article.data.description),
      pubDate: dateOnlyToFeedInstant(article.data.date),
      link: `/writing/${article.id}/`,
    })),
    xmlns: { atom: 'http://www.w3.org/2005/Atom' },
    customData: `<language>en-us</language>${lastBuildDateElement(
      articles.flatMap((article) =>
        [article.data.date, article.data.updated].map((d) => d && dateOnlyToFeedInstant(d))
      )
    )}<atom:link href="${new URL('/rss.xml', context.site)}" rel="self" type="application/rss+xml"/>`,
  });
}
