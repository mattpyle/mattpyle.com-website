import type { APIRoute } from 'astro';
import { getCollection } from 'astro:content';
import { formatLogLine } from '../../lib/agent-surfaces.mjs';
import { withPublicImages } from '../../lib/content-image-urls';
import { showDrafts } from '../../lib/show-drafts';
import { SITE_NAME } from '../../data/site-sections.mjs';
import { modifiedInstant } from '../../lib/entry-dates.mjs';
import { rewriteVideoTags } from '../../lib/video-embed.mjs';

export const prerender = false;

function yamlString(value: string): string {
  return JSON.stringify(value);
}

function yamlList(values: string[]): string {
  return `[${values.map(yamlString).join(', ')}]`;
}

export const GET: APIRoute = async ({ params, site, request }) => {
  console.log(formatLogLine('writing.md', { slug: params.slug, accept: request.headers.get('accept') }));

  const articles = await getCollection('writing', ({ data }) => showDrafts || !data.draft);
  const article = articles.find((entry) => entry.id === params.slug);

  if (!article) {
    return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }

  const base = site!.toString().replace(/\/$/, '');
  const canonicalUrl = `${base}/writing/${article.id}/`;
  const { title, date, updated, description, tags } = article.data;

  const frontmatter = [
    '---',
    `title: ${yamlString(title)}`,
    `author: ${yamlString(SITE_NAME)}`,
    `datePublished: ${date.toISOString()}`,
    ...(updated ? [`dateModified: ${modifiedInstant(updated, date).toISOString()}`] : []),
    `description: ${yamlString(description)}`,
    ...(tags.length > 0 ? [`tags: ${yamlList(tags)}`] : []),
    `canonical: ${canonicalUrl}`,
    `source: ${canonicalUrl}`,
    '---',
  ].join('\n');

  const markdown = withPublicImages(rewriteVideoTags(article.body ?? ''), article, base, 'keep');
  const body = `${frontmatter}\n\n# ${title}\n\n${markdown}`;

  return new Response(body, {
    headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      Link: `<${canonicalUrl}>; rel="canonical"`,
      'Cache-Control': 'public, s-maxage=3600, stale-while-revalidate=86400',
      Vary: 'Accept',
    },
  });
};
