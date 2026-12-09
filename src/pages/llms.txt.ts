import type { APIRoute } from 'astro';
import { getCollection } from 'astro:content';
import { compareChangelogEntries } from '../lib/changelog-order';
import { FIX_LOG, getFixesNewest, fixUrl } from '../lib/fix-log';
import { formatSkillsIndexLines } from '../lib/agent-skills.mjs';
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
  lines.push(`- [Home](${base}/): name, tagline, and the latest writing, projects, scorecard and changelog.`);
  lines.push(`- [Writing](${base}/writing/): all writing.`);
  lines.push(`- [Projects](${base}/projects/): side projects.`);
  lines.push(`- [Changelog](${base}/changelog/): reverse-chronological log of what has shipped on this site.`);
  lines.push(`- [${FIX_LOG.name}](${base}${FIX_LOG.path}): ${FIX_LOG.description}`);
  lines.push(`- [Scorecard](${base}/scorecard/): latest verified accessibility, performance, SEO, and agentic browsing scores.`);
  lines.push(`- [Activity](${base}/activity/): agent traffic to this site — fetches of its agent surfaces and pages served as Markdown, counted per UTC hour.`);
  lines.push(`- [About](${base}/about/): full bio, interests, contact links.`);
  lines.push(`- [WebMCP](${base}/webmcp/): the six WebMCP tools this site registers for in-browser AI agents (four read, two write), what they return, and how to test them.`);
  lines.push(`- [Steward](${base}/steward/): the agent-readiness auditor this site runs, the identity it arrives under in your logs, how to refuse it, and how to run an audit yourself.`);
  lines.push(`- [Audit](${base}/audit/): a form that runs Steward's fast agent-readiness audit on a site you name and shows the report in the page. The same checks as audit_site on the MCP endpoint, with no client to set up.`);
  lines.push('');

  lines.push('## Machine-readable resources');
  lines.push('');
  lines.push(`- [WebMCP tool manifest](${base}/webmcp/tools.json): names, descriptions, and input schemas for the tools above, generated from the live tool objects.`);
  lines.push(`- [WebMCP content index](${base}/webmcp/index.json): the JSON index those tools read — author entity, section map, and every published article, project, and changelog entry.`);
  lines.push(...formatSkillsIndexLines(base, skillsIndex.skills));
  lines.push(`- [A2A Agent Card](${base}/.well-known/agent-card.json): Steward, this site's A2A agent. Three skills, answered by a JSON-RPC 2.0 endpoint at ${base}/a2a (A2A 1.0, no auth; methods SendMessage, SendStreamingMessage, GetTask and CancelTask): a message that names no skill goes to consult-on-a-site, where a Claude model audits a site you name and answers in a Task that completes with a plan; audit-a-site, named in metadata, returns the raw audit report with no model, its deep tier as a Task you poll with GetTask; and ask-about-site, named in metadata, returns a fixed answer about this site as a direct Message. Full calling notes are in agents.md.`);
  lines.push(`- [MCP server discovery](${base}/.well-known/mcp-server): the discovery document for this site's MCP endpoint, per draft-serra-mcp-discovery-uri. It names the streamable-HTTP endpoint at ${base}/mcp, which needs no auth; audit_site(url) runs the fast audit and answers in the same call, and tools/list enumerates the rest. Full notes are on the Steward page.`);
  lines.push(`- [MCP Server Card](${base}/mcp/server-card): the same endpoint described the MCP project's own way, per SEP-2127. Identity, transport, and the protocol versions ${base}/mcp negotiates; it lists no tools, because the spec leaves those to tools/list. Also served at ${base}/.well-known/mcp/server-card.json, the path scanners probe. Media type application/mcp-server-card+json.`);
  lines.push(`- [ARD catalogue](${base}/.well-known/ard.json): this site's Agentic Resource Discovery publisher catalogue, per the ARD specification v0.91. Four entries — the A2A Agent Card, the MCP Server Card, and the two Agent Skills — each pointing at the artifact's own URL rather than restating it. The fuller description is in agents.md.`);
  lines.push(`- [Poppy discovery document](${base}/.well-known/poppy.json): this site's Personal Agent Protocol poppy.json, draft 0.2. Protocol version, organization and an empty web object only: the draft requires an OAuth issuer for every other member and this site has no sign-in. Also in agents.md.`);
  lines.push(`- [Steward's Signature Agent Card](${base}/.well-known/signature-agent-card): the Web Bot Auth identity of the steward-audit auditor, per draft-meunier-webbotauth-registry-03, and also its OAuth Client ID Metadata Document. Signed Steward requests name it in Signature-Agent with type=cimd.`);
  lines.push(`- [Steward's key directory](${base}/.well-known/http-message-signatures-directory): the Ed25519 public keys that verify Steward's request signatures, per draft-ietf-webbotauth-httpsig-protocol-00.`);
  lines.push(`- [scorecard.json](${base}/scorecard.json): every scorecard run as JSON — the same numbers /scorecard displays.`);
  lines.push(`- [activity.json](${base}/activity.json): the agent-traffic counts as JSON — the same numbers /activity displays, at UTC-hour resolution.`);
  lines.push(`- [Writing feed](${base}/rss.xml): RSS feed of the writing, for subscribing to new posts.`);
  lines.push(`- [Changelog feed](${base}/changelog/rss.xml): RSS feed of the changelog, for following what ships on this site.`);
  lines.push(`- [llms-full.txt](${base}/llms-full.txt): the full plain-text content export.`);
  lines.push(`- [agents.md](${base}/agents.md): how to read and cite this site.`);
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
