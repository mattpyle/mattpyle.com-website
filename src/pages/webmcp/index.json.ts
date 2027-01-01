import type { APIRoute } from 'astro';
import { getCollection } from 'astro:content';
import a2aDigest from '../../data/a2a-digest.json';
import { agentEntryPoints } from '../../lib/agent-entry-points.mjs';
import { compareChangelogEntries } from '../../lib/changelog-order';
import { modifiedInstant } from '../../lib/entry-dates.mjs';
import { fixTime, fixUrl, getFixesNewest } from '../../lib/fix-log';
import {
  SITE_DESCRIPTION,
  SITE_NAME,
  sitePages,
  sitePerson,
  siteSections,
} from '../../data/site-sections.mjs';

export const GET: APIRoute = async ({ site }) => {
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
  const fixes = await getFixesNewest();

  const index = {
    generated: new Date().toISOString(),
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
    agents: agentEntryPoints(a2aDigest.surfaces),
    writing: articles.map((article) => ({
      title: article.data.title,
      slug: article.id,
      url: `${base}/writing/${article.id}/`,
      date: article.data.date.toISOString(),
      ...(article.data.updated
        ? { updated: modifiedInstant(article.data.updated, article.data.date).toISOString() }
        : {}),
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
    changelog: changelog.map((entry) => ({
      title: entry.data.title,
      slug: entry.id,
      url: `${base}/changelog/${entry.id}/`,
      date: entry.data.date.toISOString(),
      ...(entry.data.publishedAt ? { publishedAt: entry.data.publishedAt.toISOString() } : {}),
      ...(entry.data.updated
        ? { updated: modifiedInstant(entry.data.updated, entry.data.publishedAt ?? entry.data.date).toISOString() }
        : {}),
      type: entry.data.type,
      significance: entry.data.significance,
      tags: entry.data.tags,
      description: entry.data.summary,
    })),
    fixes: fixes.map((fix) => ({
      title: fix.data.title,
      url: `${base}${fixUrl(fix)}`,
      date: fixTime(fix).toISOString(),
      type: fix.data.type,
      description: fix.data.lead,
    })),
  };

  return new Response(JSON.stringify(index, null, 2), {
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
};
