import { classifyClient, isPageClient, isPublishedPage, isSelfAuditFamily } from './agent-hits.mjs';
import { isAgentSurface } from './agent-surfaces.mjs';
import { NEGOTIATED_FETCH_HEADER, pageForMarkdownSibling } from './markdown-negotiation.mjs';
import { observationWriter } from './observation-writer.mjs';

const surfaces = new Map([
  ['/robots.txt', 'robots'], ['/llms.txt', 'llms'], ['/llms-full.txt', 'llms_full'],
  ['/agents.md', 'agents'], ['/webmcp/tools.json', 'webmcp_tools'], ['/webmcp/index.json', 'webmcp_index'],
  ['/mcp/server-card', 'mcp_card'], ['/.well-known/mcp-server', 'mcp_card'],
  ['/.well-known/mcp/server-card.json', 'mcp_card'], ['/.well-known/agent-card.json', 'a2a_card'],
  ['/sitemap-index.xml', 'sitemap'], ['/sitemap-0.xml', 'sitemap'],
]);

/** @param {string} path */
function routeFor(path) {
  const normal = path.replace(/\/$/, '') || '/';
  if (isAgentSurface(path)) return surfaces.get(normal) ?? 'well_known';
  const page = pageForMarkdownSibling(path);
  if (page && isPublishedPage(page)) return 'direct_markdown';
  if (!isPublishedPage(normal)) return 'other';
  return normal.startsWith('/writing/') ? 'article' : 'page';
}

/** @param {string} path */
async function publishedReference(path) {
  const page = pageForMarkdownSibling(path) ?? (path.replace(/\/$/, '') || '/');
  if (isAgentSurface(path) || !isPublishedPage(page)) return null;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(page));
  return 'page-' + Array.from(new Uint8Array(digest, 0, 16), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** @param {(row: object) => unknown} sink */
export function createHttpObserver(sink) {
  const write = observationWriter(sink);
  /**
   * @param {Request} request
   * @param {number} started
   * @param {number | null} siblingStatus
   * @param {Response | undefined} response
   */
  return (request, started, siblingStatus, response) => {
    if (!['GET', 'HEAD'].includes(request.method) || request.headers.has(NEGOTIATED_FETCH_HEADER)) return;
    return write(started, async () => {
      const path = new URL(request.url).pathname;
      const family = classifyClient(request.headers.get('user-agent'));
      const client = isSelfAuditFamily(family) ? 'self' : isPageClient(family) ? 'claimed_agent' : 'unknown';
      const decision = !response ? 'exception' : response.status === 301 || response.status === 308 ? 'redirect' :
        siblingStatus !== null && siblingStatus >= 200 && siblingStatus < 300 ? 'markdown' : 'pass';
      return {
        source: 'http', method: request.method, route: routeFor(path), pageRef: await publishedReference(path),
        client, decision, siblingStatus, status: decision === 'pass' ? null : response?.status ?? null,
      };
    });
  };
}
