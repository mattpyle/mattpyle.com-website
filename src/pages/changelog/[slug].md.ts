import type { APIRoute } from 'astro';
import { getCollection } from 'astro:content';
import { formatLogLine } from '../../lib/agent-surfaces.mjs';
import { withPublicImages } from '../../lib/content-image-urls';
import { modifiedInstant } from '../../lib/entry-dates.mjs';
import { showDrafts } from '../../lib/show-drafts';
import { SITE_NAME } from '../../data/site-sections.mjs';

export const prerender = false;

function yamlString(value: string): string {
  return JSON.stringify(value);
}

function yamlList(values: string[]): string {
  return `[${values.map(yamlString).join(', ')}]`;
}

export const GET: APIRoute = async ({ params, site, request }) => {
  console.log(formatLogLine('changelog.md', { slug: params.slug, accept: request.headers.get('accept') }));

  const entries = await getCollection('changelog', ({ data }) => showDrafts || !data.draft);
  const entry = entries.find((item) => item.id === params.slug);

  if (!entry) {
    return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }

  const base = site!.toString().replace(/\/$/, '');
  const canonicalUrl = `${base}/changelog/${entry.id}/`;
  const { title, date, publishedAt, updated, summary, type, significance, tags } = entry.data;
  const revisedOn = updated && updated.getTime() !== date.getTime() ? updated : null;

  const frontmatter = [
    '---',
    `title: ${yamlString(title)}`,
    `author: ${yamlString(SITE_NAME)}`,
    `datePublished: ${(publishedAt ?? date).toISOString()}`,
    `dateShipped: ${date.toISOString()}`,
    ...(revisedOn ? [`dateModified: ${modifiedInstant(revisedOn, publishedAt ?? date).toISOString()}`] : []),
    `description: ${yamlString(summary)}`,
    `type: ${yamlString(type)}`,
    `significance: ${yamlString(significance)}`,
    ...(tags.length > 0 ? [`tags: ${yamlList(tags)}`] : []),
    `canonical: ${canonicalUrl}`,
    `source: ${canonicalUrl}`,
    '---',
  ].join('\n');

  const body = `${frontmatter}\n\n# ${title}\n\n${withPublicImages(entry.body ?? '', entry, base, 'keep')}`;

  return new Response(body, {
    headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      Link: `<${canonicalUrl}>; rel="canonical"`,
      'Cache-Control': 'public, s-maxage=3600, stale-while-revalidate=86400',
      Vary: 'Accept',
    },
  });
};
