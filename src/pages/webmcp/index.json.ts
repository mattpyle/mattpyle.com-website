import type { APIRoute } from 'astro';
import { getCollection } from 'astro:content';
import { compareChangelogEntries } from '../../lib/changelog-order';
import { changelogRevisedOn } from '../../lib/changelog-revision';
import {
  SITE_DESCRIPTION,
  SITE_NAME,
  sitePages,
  sitePerson,
  siteSections,
} from '../../data/site-sections.mjs';

/**
 * The single data source behind the WebMCP tools (see src/components/WebMCP.astro).
 * Prerenders to dist/webmcp/index.json at build — no on-demand rendering needed.
 *
 * The `site` block restates the Person/WebSite JSON-LD in src/layouts/Layout.astro. It used to
 * restate the section list too; that now comes from src/data/site-sections.mjs, which the A2A
 * digest also reads, so the two agent-facing surfaces cannot describe the site differently.
 */
export const GET: APIRoute = async ({ site }) => {
  // Derive the host from astro.config.mjs `site` so this file can never emit a
  // different host than the canonicals and sitemap do.
  const base = site!.toString().replace(/\/$/, '');

  const articles = (await getCollection('writing', ({ data }) => !data.draft)).sort(
    (a, b) => b.data.date.getTime() - a.data.date.getTime()
  );
  const projects = (await getCollection('projects')).sort(
    (a, b) => b.data.date.getTime() - a.data.date.getTime()
  );
  const changelog = (await getCollection('changelog', ({ data }) => !data.draft)).sort(
    compareChangelogEntries
  );

  const index = {
    generated: new Date().toISOString(),
    // Reciprocal pointers. This file is the *content* index the tools read, not a WebMCP
    // manifest — and it is the more guessable of the two URLs under /webmcp/. Point at the
    // manifest and the human page so an agent that lands here first doesn't mistake it for
    // the tool surface. (The name stays: live tools fetch this URL and it is published.)
    docs: `${base}/webmcp/`,
    tools: `${base}/webmcp/tools.json`,
    site: {
      name: SITE_NAME,
      url: `${base}/`,
      description: SITE_DESCRIPTION,
      person: sitePerson(base),
      sections: siteSections(base),
      pages: sitePages(base),
    },
    writing: articles.map((article) => ({
      title: article.data.title,
      slug: article.id,
      url: `${base}/writing/${article.id}/`,
      date: article.data.date.toISOString(),
      ...(article.data.updated ? { updated: article.data.updated.toISOString() } : {}),
      tags: article.data.tags,
      description: article.data.description,
    })),
    projects: projects.map((project) => ({
      title: project.data.title,
      slug: project.id,
      url: `${base}/projects/#project-${project.id}`,
      date: project.data.date.toISOString(),
      status: project.data.status,
      tags: project.data.tags,
      description: project.data.description,
      ...(project.data.github ? { github: project.data.github } : {}),
      ...(project.data.live ? { live: project.data.live } : {}),
    })),
    // `description` mirrors `summary` so search_content's shared matcher (which reads
    // .title/.description/.tags) covers changelog entries with no special-casing.
    // `updated` appears only for a revision after publication (see changelogRevisedOn).
    changelog: changelog.map((entry) => {
      const revisedOn = changelogRevisedOn(entry.data);
      return {
        title: entry.data.title,
        slug: entry.id,
        url: `${base}/changelog/${entry.id}/`,
        date: entry.data.date.toISOString(),
        ...(entry.data.publishedAt ? { publishedAt: entry.data.publishedAt.toISOString() } : {}),
        ...(revisedOn ? { updated: revisedOn.toISOString() } : {}),
        type: entry.data.type,
        significance: entry.data.significance,
        tags: entry.data.tags,
        description: entry.data.summary,
      };
    }),
  };

  return new Response(JSON.stringify(index, null, 2), {
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
};
