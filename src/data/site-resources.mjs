import { SKILL_IDS } from '../lib/a2a-audit-skill.mjs';
import { A2A_METHODS } from '../lib/a2a-methods.mjs';
import { countWord, joinAnd } from '../lib/count-words.mjs';
import { firstSentence } from '../lib/agent-skills.mjs';

const capitalised = (/** @type {string} */ word) => `${word[0].toUpperCase()}${word.slice(1)}`;

/**
 * @typedef {{ name: string, url: string, description: string }} SiteSkill
 * @typedef {{ skills: SiteSkill[], ardEntryCount: number }} SiteFacts
 * @typedef {{ name: string, path: string, summary: string }} ResourceChild
 * @typedef {{ name: string, path: string | null, summary: string, detail?: string, children?: ResourceChild[] }} ResourceRecord
 */

/**
 * @param {string} base
 * @param {SiteFacts} facts
 * @returns {ResourceRecord[]}
 */
export function siteResources(base, { skills, ardEntryCount }) {
  const skillCount = countWord(skills.length);
  return [
    {
      name: 'Sitemap',
      path: '/sitemap-index.xml',
      summary: 'Every published URL, with lastmod.',
      detail: 'Generated on every build by `@astrojs/sitemap`.',
    },
    {
      name: 'robots.txt',
      path: '/robots.txt',
      summary: 'Crawl rules that explicitly allow all crawlers, AI and LLM crawlers included.',
    },
    {
      name: 'llms.txt',
      path: '/llms.txt',
      summary: 'Concise Markdown index of every page and machine-readable resource, per the llms.txt convention.',
    },
    {
      name: 'llms-full.txt',
      path: '/llms-full.txt',
      summary: 'Full plain-text export of all published content plus the scorecard snapshot.',
      detail:
        'Its own introduction lists the sections: the WebMCP tools note, the current scorecard snapshot, all published writing and projects, the changelog and the fix log, generated at build time from the same content that backs the site.',
    },
    {
      name: 'agents.md',
      path: '/agents.md',
      summary: 'Plain-language brief for agents reading, summarising, or citing the site.',
    },
    {
      name: 'Writing feed',
      path: '/rss.xml',
      summary: 'RSS 2.0 feed of the writing, for following new posts.',
    },
    {
      name: 'Changelog feed',
      path: '/changelog/rss.xml',
      summary: 'RSS 2.0 feed of the changelog, for following what ships on this site.',
    },
    {
      name: 'WebMCP tool manifest',
      path: '/webmcp/tools.json',
      summary:
        'Name, description, input schema, return summary and an example call for every WebMCP tool, generated at build time from the live tool objects.',
      detail: 'It cannot drift from what an agent actually receives.',
    },
    {
      name: 'WebMCP content index',
      path: '/webmcp/index.json',
      summary:
        'The JSON index the WebMCP tools read: author entity, section map, and every published article, project, changelog entry, and fix log entry.',
      detail: 'A plain static file; any agent can fetch it directly, no tool call required.',
    },
    {
      name: 'A2A Agent Card',
      path: '/.well-known/agent-card.json',
      summary: `This site's A2A agent, Steward. ${capitalised(countWord(SKILL_IDS.length))} skills, answered by a JSON-RPC 2.0 endpoint at ${base}/a2a (A2A 1.0, no auth; methods ${joinAnd([...A2A_METHODS])}): a message that names no skill goes to consult-on-a-site, where a Claude model audits a site you name and answers in a Task that completes with a plan; audit-a-site, named in metadata, returns the raw audit report with no model, its deep tier as a Task you poll with GetTask; and ask-about-site, named in metadata, returns a fixed answer about this site as a direct Message.`,
      detail: 'It is served as `application/a2a+json`, and the A2A section below has the full calling notes.',
    },
    {
      name: 'MCP server discovery',
      path: '/.well-known/mcp-server',
      summary: `The older discovery document for this site's MCP endpoint, per draft-serra-mcp-discovery-uri, an individual draft that expired on 2026-09-27. The site keeps it for clients that still request it; the current routes are the server card at /mcp/server-card and the AI Catalog at /.well-known/ai-catalog.json. It names the streamable-HTTP endpoint at ${base}/mcp, which needs no auth; audit_site(url) runs the fast audit and answers in the same call, and tools/list enumerates the rest. Full notes are on the Steward page.`,
      detail: 'It is served as `application/json`, per revision `-04` of that draft.',
    },
    {
      name: 'MCP Server Card',
      path: '/mcp/server-card',
      summary: `The same endpoint described the MCP project's own way, per SEP-2127. Identity, transport, and the protocol versions ${base}/mcp negotiates; it lists no tools, because the spec leaves those to tools/list. SEP-2127 gives a client two routes to it: \`<streamable-http-url>/server-card\`, which is this path, and the AI Catalog at /.well-known/ai-catalog.json, which names it. Media type application/mcp-server-card+json.`,
      detail:
        'It shares no field name with the expired IETF discovery document. A copy also answers at `/.well-known/mcp/server-card.json`, a rewrite onto this file, because some clients try it; the MCP server card extension does not recommend that placement.',
    },
    {
      name: "Steward's Signature Agent Card",
      path: '/.well-known/signature-agent-card',
      summary:
        'The Web Bot Auth identity of the steward-audit auditor, per draft-meunier-webbotauth-registry-04, and also its OAuth Client ID Metadata Document.',
      detail: 'It is served as `application/json`; its `client_id` is its own URL, and its `jwks_uri` names the key directory.',
    },
    {
      name: "Steward's key directory",
      path: '/.well-known/http-message-signatures-directory',
      summary:
        "The Ed25519 public keys that verify Steward's request signatures. The directory follows draft-ietf-webbotauth-httpsig-protocol-01, and signed Steward requests name it in Signature-Agent, with no parameter, as that draft says.",
      detail:
        'They are a JWK Set served as `application/http-message-signatures-directory+json`, each `kid` its JWK thumbprint.',
    },
    {
      name: "Argus's Signature Agent Card",
      path: '/.well-known/argus/signature-agent-card',
      summary:
        'The Web Bot Auth identity of the Argus site inspector, per draft-meunier-webbotauth-registry-04, and also its OAuth Client ID Metadata Document.',
      detail: 'It is served as `application/json`; its `client_id` is its own URL, and its `jwks_uri` names Argus\'s own key directory.',
    },
    {
      name: "Argus's key directory",
      path: '/.well-known/argus/http-message-signatures-directory',
      summary: "The Ed25519 public keys that verify Argus's request signatures. Argus and Steward share no key.",
      detail:
        'They are a JWK Set served as `application/http-message-signatures-directory+json`, each `kid` its JWK thumbprint.',
    },
    {
      name: 'Agent Skills index',
      path: '/.well-known/agent-skills/index.json',
      summary: `The Agent Skills Discovery RFC v0.2.0 index. It lists ${skillCount} skills, each with a sha256 digest of the artifact so a client can verify what it downloaded.`,
      detail:
        'Its `$schema` is `https://schemas.agentskills.io/discovery/0.2.0/schema.json`, and each skill is served as `text/markdown`. The digests are generated at build and verified against the built files, so they are safe to check.',
      children: skills.map((skill) => ({ name: skill.name, path: skill.url, summary: firstSentence(skill.description) })),
    },
    {
      name: 'ARD catalogue',
      path: '/.well-known/ard.json',
      summary: `This site's Agentic Resource Discovery publisher catalogue, per draft-bu-dawn-ard-discovery-00, an individual IETF draft. ${capitalised(countWord(ardEntryCount))} entries — the A2A Agent Card, the MCP Server Card, and the ${skillCount} Agent Skills — each pointing at the artifact's own URL rather than restating it.`,
      detail:
        'That way the catalogue cannot contradict the documents it points at. It is served as `application/ard+json`, and advertised two ways: the well-known path itself, and a `<link rel="ard">` element on every page; no DNS records are published for it.',
    },
    {
      name: 'AI Catalog',
      path: '/.well-known/ai-catalog.json',
      summary:
        'The entries of the ARD catalogue as an AI Catalog document, the route the MCP server card extension gives a client that starts from the domain name.',
      detail:
        'It is served as `application/ai-catalog+json` with `specVersion` 0.9, built from the ARD manifest, and advertised by `<link rel="ai-catalog">` on every page.',
    },
    {
      name: 'Poppy discovery document',
      path: '/.well-known/poppy.json',
      summary:
        "This site's Personal Agent Protocol poppy.json, draft 0.2. Protocol version, organization and an empty web object only: the draft requires an OAuth issuer for every other member and this site has no sign-in.",
      detail:
        'It is served as `application/json`. The draft\'s own words for that case: the site "can only be browsed as an ordinary website". The A2A and MCP endpoints are not listed in it, because the draft has no slot for them without an issuer.',
    },
    {
      name: 'DNS discovery (DNS-AID)',
      path: null,
      summary:
        'DNSSEC-signed `SVCB` and `HTTPS` records at `_index._agents.mattpyle.com` and `_a2a._agents.mattpyle.com` point agents at this origin. They follow `draft-mozleywilliams-dnsop-dnsaid-02`, which `draft-mozleywilliams-dawn-dnsaid-00` has since replaced; they have not been changed to match it.',
      detail: '`_a2a._agents` is the DNS-side pointer to the A2A endpoint.',
    },
    {
      name: 'scorecard.json',
      path: '/scorecard.json',
      summary: 'Every scorecard run as JSON: the same numbers /scorecard displays.',
    },
    {
      name: 'activity.json',
      path: '/activity.json',
      summary: 'The agent-traffic counts as JSON: the same numbers /activity displays, at UTC-hour resolution.',
    },
  ];
}
