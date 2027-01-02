import type { APIRoute } from 'astro';
import { getCollection } from 'astro:content';
import { SCORECARD } from '../data/scorecard';
import { compareChangelogEntries } from '../lib/changelog-order';
import { withPublicImages } from '../lib/content-image-urls';
import { FIX_LOG, fixDate, fixTime, fixUrl, getFixesNewest, prUrl } from '../lib/fix-log';
import { rewriteVideoTags } from '../lib/video-embed.mjs';
import { SITE_MAKER_LINE, SITE_ROLE_LINE } from '../data/site-sections.mjs';

function formatDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function demoteHeadings(body: string): string {
  let fence: { char: string; length: number } | null = null;
  return body
    .split('\n')
    .map((line) => {
      const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})/);
      if (fence) {
        if (
          fenceMatch &&
          fenceMatch[1][0] === fence.char &&
          fenceMatch[1].length >= fence.length &&
          line.slice(fenceMatch[0].length).trim() === ''
        ) {
          fence = null;
        }
        return line;
      }
      if (fenceMatch) {
        fence = { char: fenceMatch[1][0], length: fenceMatch[1].length };
        return line;
      }
      const heading = line.match(/^( {0,3})(#{1,6})(?=[ \t]|$)/);
      if (!heading) return line;
      const level = heading[2].length;
      const demoted = '#'.repeat(Math.min(6, Math.max(4, level + 2)));
      return heading[1] + demoted + line.slice(heading[0].length);
    })
    .join('\n');
}

export const GET: APIRoute = async ({ site }) => {
  const base = site!.toString().replace(/\/$/, '');

  const publicImages = (body: string, entry: { filePath?: string }) =>
    withPublicImages(body, entry, base, 'throw');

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

  lines.push('# Matt Pyle — Full Content Export');
  lines.push('');
  lines.push(
    `${SITE_ROLE_LINE} ${SITE_MAKER_LINE} This exports, from mattpyle.com, a note on the WebMCP tools, the current public scorecard snapshot, every published article and project, the changelog and the fix log, generated at build time from the same content that backs the live site.`
  );
  lines.push('');
  lines.push(`See ${base}/agents.md for citation guidance.`);
  lines.push('');
  lines.push('---');
  lines.push('');

  lines.push('## WebMCP tools (experimental)');
  lines.push('');
  lines.push(
    'The live pages register six WebMCP tools on window.toolManager, or on document.modelContext in a browser without it. Four are read-only: describe_site, get_recent_writing, search_content, and list_related_sites (the site\'s curated web ring). Two are write tools: set_appearance, which switches this site between its modern and retro appearances, and sign_guestbook, which appends a name and a message to the guest book on the homepage. Both writes are client-local, going to keys in the calling browser\'s own localStorage; they change no server state and affect no other visitor, and nobody else will ever see a guest-book entry written this way. Entries written through sign_guestbook are recorded as agent-written and render with a visible "signed by agent" badge; the provenance is set by the code path that wrote the entry, not by a field the caller passes.'
  );
  lines.push('');
  lines.push(
    'They are callable only by in-browser agents that implement WebMCP; a doc-reading agent cannot invoke them from this file. ' +
      'Each tool declares an outputSchema for its parsed result. Measured on Chrome 160.0.8195.19, document.modelContext.getTools() returns each tool with a source field, the window that registered it; Chromium 159.0.8154.6 names that field window.'
  );
  lines.push('');
  lines.push(
    `Machine-readable: ${base}/webmcp/tools.json is the tool manifest (names, descriptions, input schemas, example calls), generated from the live tool objects. ${base}/webmcp/index.json is the static content index the tools read — the same author entity, section map, writing list, projects list, changelog, and fix log exported below — and you can fetch it directly. ${base}/webmcp/ is the human-facing page, with the per-tool detail and the current state of the standard.`
  );
  lines.push('');
  lines.push('---');
  lines.push('');

  lines.push('## Scorecard');
  lines.push('');
  lines.push(`URL: ${base}/scorecard/`);
  lines.push(`Verified: ${SCORECARD.verified.iso}`);
  lines.push(`Scope: ${SCORECARD.scope}`);
  lines.push(`Tools: ${SCORECARD.tools.join(', ')}`);
  lines.push('');
  for (const metric of SCORECARD.metrics) {
    lines.push(
      `- ${metric.name}: ${metric.value} / ${metric.maximum} (${metric.status}) — ${metric.description}`
    );
  }
  lines.push('');
  lines.push('---');
  lines.push('');

  lines.push('## Writing');
  lines.push('');
  for (const article of articles) {
    lines.push(`### ${article.data.title}`);
    lines.push('');
    lines.push(`URL: ${base}/writing/${article.id}/`);
    lines.push(`Markdown: ${base}/writing/${article.id}.md`);
    lines.push(`Date: ${formatDate(article.data.date)}`);
    if (article.data.updated) lines.push(`Updated: ${formatDate(article.data.updated)}`);
    lines.push(`Tags: ${article.data.tags.join(', ')}`);
    lines.push('');
    lines.push(article.data.description);
    lines.push('');
    lines.push(demoteHeadings(publicImages(rewriteVideoTags(article.body ?? ''), article)));
    lines.push('');
    lines.push('---');
    lines.push('');
  }

  lines.push('## Projects');
  lines.push('');
  for (const project of projects) {
    lines.push(`### ${project.data.title}`);
    lines.push('');
    lines.push(`Status: ${project.data.status}`);
    lines.push(`Date: ${formatDate(project.data.date)}`);
    lines.push(`Tags: ${project.data.tags.join(', ')}`);
    if (project.data.github) lines.push(`GitHub: ${project.data.github}`);
    if (project.data.live) lines.push(`Live: ${project.data.live}`);
    lines.push('');
    lines.push(project.data.description);
    lines.push('');
    lines.push(demoteHeadings(publicImages(project.body ?? '', project)));
    lines.push('');
    lines.push('---');
    lines.push('');
  }

  lines.push('## Changelog');
  lines.push('');
  for (const entry of changelog) {
    lines.push(`### ${entry.data.title}`);
    lines.push('');
    lines.push(`URL: ${base}/changelog/${entry.id}/`);
    lines.push(`Date: ${formatDate(entry.data.date)}`);
    if (entry.data.updated && entry.data.updated.getTime() !== entry.data.date.getTime()) {
      lines.push(`Updated: ${formatDate(entry.data.updated)}`);
    }
    if (entry.data.publishedAt) lines.push(`Published: ${entry.data.publishedAt.toISOString()}`);
    lines.push(`Type: ${entry.data.type}`);
    lines.push(`Significance: ${entry.data.significance}`);
    lines.push(`Tags: ${entry.data.tags.join(', ')}`);
    lines.push('');
    lines.push(entry.data.summary);
    lines.push('');
    lines.push(demoteHeadings(publicImages(entry.body ?? '', entry)));
    lines.push('');
    lines.push('---');
    lines.push('');
  }

  lines.push(`## ${FIX_LOG.name}`);
  lines.push('');
  for (const fix of fixes) {
    lines.push(`### ${fix.data.title}`);
    lines.push('');
    lines.push(`URL: ${base}${fixUrl(fix)}`);
    lines.push(`Date: ${fixDate(fixTime(fix))}`);
    lines.push(`Type: ${fix.data.type}`);
    lines.push(`Status: ${fix.data.status}`);
    lines.push('');
    lines.push(fix.data.lead);
    lines.push('');
    lines.push(demoteHeadings(publicImages(fix.body ?? '', fix)));
    lines.push('');
    for (const m of fix.data.measures ?? []) {
      const [beforeName, afterName] = m.sides ?? ['Before', 'After'];
      const shown = (value: string) => (m.quoted ? `"${value}"` : value);
      lines.push(`${m.label}: ${beforeName} ${shown(m.before)}, ${afterName} ${shown(m.after)}`);
    }
    for (const c of fix.data.changes) lines.push(`Change: ${c.title} (${prUrl(c.number)})`);
    lines.push('');
    lines.push('---');
    lines.push('');
  }

  return new Response(lines.join('\n'), {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
};
