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

/**
 * @param {(row: object) => unknown} sink
 * @param {boolean} [pilot]
 */
export function createHttpObserver(sink, pilot = false) {
  const write = observationWriter(sink);
  /**
   * @param {Request} request
   * @param {number} started
   * @param {number | null} siblingStatus
   * @param {Response | undefined} response
   * @param {Promise<{verification: string}>} [identity]
   */
  return (request, started, siblingStatus, response, identity) => {
    if (!['GET', 'HEAD'].includes(request.method) || request.headers.has(NEGOTIATED_FETCH_HEADER)) return;
    const path = new URL(request.url).pathname;
    const route = routeFor(path);
    const family = classifyClient(request.headers.get('user-agent'));
    const self = isSelfAuditFamily(family);
    const claimed = isPageClient(family);
    const ordinary = siblingStatus === null && response !== undefined;
    const page = route === 'article' || route === 'page';
    if (pilot && (self || route === 'robots' || route === 'sitemap' || (ordinary && route === 'other'))) return;
    if (pilot && ordinary && page && !claimed && !request.headers.has('signature-agent')) return;
    return write(started, async () => {
      const verified = (await identity)?.verification === 'signed';
      if (pilot && ordinary && page && !verified && !claimed) return;
      const client = self ? 'self' : verified ? 'verified_agent' : claimed ? 'claimed_agent' : 'unknown';
      const decision = !response ? 'exception' : response.status === 301 || response.status === 308 ? 'redirect' :
        siblingStatus !== null && siblingStatus >= 200 && siblingStatus < 300 ? 'markdown' : 'pass';
      return {
        source: 'http', method: request.method, route, pageRef: await publishedReference(path),
        client, decision, siblingStatus, status: decision === 'pass' ? null : response?.status ?? null,
      };
    });
  };
}
