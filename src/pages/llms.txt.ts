import type { APIRoute } from 'astro';
import { getCollection } from 'astro:content';
import { compareChangelogEntries } from '../lib/changelog-order';
import { FIX_LOG, getFixesNewest, fixUrl } from '../lib/fix-log';
import { llmsPageLines, llmsResourceLines } from '../lib/agent-lists.mjs';
import { readArdEntryCount } from '../lib/site-facts.mjs';
import skillsIndex from '../data/agent-skills-index.json';
import { SITE_MAKER_LINE, SITE_ROLE_LINE } from '../data/site-sections.mjs';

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

  const lines: string[] = [];

  lines.push('# Matt Pyle');
  lines.push('');
  lines.push(
    `> ${SITE_ROLE_LINE} ${SITE_MAKER_LINE} This site is his personal blog and a home for his hobby projects — no product, no company, nothing for sale.`
  );
  lines.push('');
  lines.push(
    `For a fuller machine-readable rundown of the site, see [llms-full.txt](${base}/llms-full.txt). For guidance on citing this site, see [agents.md](${base}/agents.md).`
  );
  lines.push('');

  lines.push('## Pages');
  lines.push('');
  lines.push(...llmsPageLines(base));
  lines.push('');

  lines.push('## Machine-readable resources');
  lines.push('');
  lines.push(...llmsResourceLines(base, { skills: skillsIndex.skills, ardEntryCount: readArdEntryCount(process.cwd()) }));
  lines.push('');

  lines.push('## Writing');
  lines.push('');
  for (const article of articles) {
    lines.push(
      `- [${article.data.title}](${base}/writing/${article.id}/): ${article.data.description} ([Markdown](${base}/writing/${article.id}.md))`
    );
  }
  lines.push('');

  const writingTags = [...new Set(articles.flatMap(a => a.data.tags))].sort();
  if (writingTags.length > 0) {
    const tagCounts = writingTags.map(tag => {
      const count = articles.filter(a => a.data.tags.includes(tag)).length;
      return `${tag} (${count})`;
    });
    lines.push(`Tags used across these posts, with the number carrying each: ${tagCounts.join(', ')}. They are metadata, not pages — there is no per-tag URL to link.`);
    lines.push('');
  }

  lines.push('## Projects');
  lines.push('');
  for (const project of projects) {
    lines.push(
      `- [${project.data.title}](${base}/projects/#project-${project.id}) (${project.data.status}): ${project.data.description}`
    );
  }
  lines.push('');

  lines.push('## Changelog');
  lines.push('');
  for (const entry of changelog) {
    lines.push(
      `- [${entry.data.title}](${base}/changelog/${entry.id}/) (${entry.data.type}, ${entry.data.significance}): ${entry.data.summary}`
    );
  }
  lines.push('');

  lines.push(`## ${FIX_LOG.name}`);
  lines.push('');
  for (const fix of fixes) {
    lines.push(`- [${fix.data.title}](${base}${fixUrl(fix)}) (${fix.data.type}, ${fix.data.status}): ${fix.data.lead}`);
  }
  lines.push('');

  return new Response(lines.join('\n'), {
    headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
  });
};
