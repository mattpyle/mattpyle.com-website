import { next } from '@vercel/functions';
import { isPublishedPage, recordHit } from './src/lib/agent-hits.mjs';
import { observeWithoutFailingResponse } from './src/lib/observe-without-failing.mjs';
import { configuredHttpObserver } from './src/lib/http-admission.mjs';
import { identifyRequest } from './src/lib/web-bot-auth.mjs';
import { formatLogLine, formatSurfaceLine, isAgentSurface } from './src/lib/agent-surfaces.mjs';
import {
  NEGOTIATED_FETCH_HEADER,
  markdownSiblingFor,
  pageForMarkdownSibling,
  prefersMarkdown,
} from './src/lib/markdown-negotiation.mjs';
import { canonicalOnDemandPath } from './src/lib/on-demand-routes.mjs';
import { retiredUrlRedirect } from './src/lib/retired-urls.mjs';
import { trailingSlashRedirectFor } from './src/lib/trailing-slash.mjs';

const RETIRED_WRITING_SLUGS: Record<string, string> = {
  'i-turned-on-a-screen-reader': 'accessibility-and-ai',
};

const RETIRABLE = /^\/writing\/([^/.]+?)(\.md)?\/?$/;

const READ_METHODS = new Set(['GET', 'HEAD']);

const isRead = (request: Request): boolean => READ_METHODS.has(request.method);

const ENTRY_PAGE = /^\/(?:writing|changelog|fix-log)\/(?!\d+\/?$)[^/.]+\/?$/;

type Trace = {
  siblingStatus: number | null;
  identity?: ReturnType<typeof identifyRequest>;
};

function countHit(event: 'surface' | 'markdown' | 'page', path: string, request: Request, trace?: Trace): void {
  observeWithoutFailingResponse(() => {
    const identity = identifyRequest(request);
    if (trace) trace.identity = identity;
    return recordHit({ event, path, ua: request.headers.get('user-agent'), identity });
  });
}

function countDirectMarkdown(url: URL, request: Request, trace?: Trace): void {
  const page = pageForMarkdownSibling(url.pathname);
  if (!page || !isPublishedPage(page) || !isRead(request) || request.headers.has(NEGOTIATED_FETCH_HEADER)) return;
  console.log(formatLogLine('markdown', { result: 'direct', path: page, sibling: url.pathname }));
  countHit('markdown', page, request, trace);
}

function canonicalPageUrl(url: URL): string {
  const pathname = url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`;
  return `${url.origin}${pathname}`;
}

function slashRedirectOrNext(url: URL, request: Request, isPage: boolean, trace?: Trace): Response {
  const slashed = isRead(request) ? trailingSlashRedirectFor(url.pathname) : null;
  if (!slashed) {
    if (isPage) countHit('page', url.pathname, request, trace);
    const entrySibling = ENTRY_PAGE.test(url.pathname) ? markdownSiblingFor(url.pathname) : null;
    if (entrySibling) {
      return next({ headers: { Link: `<${entrySibling}>; rel="alternate"; type="text/markdown"` } });
    }
    return next();
  }
  const location = `${slashed}${url.search}`;
  console.log(`[middleware] 308 ${url.pathname}${url.search} -> ${location}`);
  return new Response(null, { status: 308, headers: { Location: location } });
}

type HttpObserver = ReturnType<typeof import('./src/lib/http-observations.mjs').createHttpObserver>;
const observer = configuredHttpObserver(process.env);

export default function middleware(request: Request) {
  return handleRequest(request, observer);
}

export async function handleRequest(request: Request, observe?: HttpObserver) {
  if (!observe) return route(request);
  const started = performance.now();
  const trace: Trace = { siblingStatus: null };
  let response: Response | undefined;
  try {
    response = await route(request, trace);
    return response;
  } finally {
    observeWithoutFailingResponse(() => observe(request, started, trace.siblingStatus, response, trace.identity));
  }
}

async function route(request: Request, trace?: Trace) {
  const url = new URL(request.url);

  const canonical = canonicalOnDemandPath(url.pathname, url.search);
  if (canonical) {
    console.log(`[middleware] 308 ${url.pathname}${url.search} -> ${canonical}`);
    return new Response(null, { status: 308, headers: { Location: canonical } });
  }

  if (isAgentSurface(url.pathname)) {
    observeWithoutFailingResponse(() =>
      console.log(
        formatSurfaceLine({
          path: url.pathname,
          ua: request.headers.get('user-agent'),
          accept: request.headers.get('accept'),
        })
      )
    );
    countHit('surface', url.pathname, request, trace);
    return next();
  }

  const retiredSection = retiredUrlRedirect(url.pathname);
  if (retiredSection) {
    console.log(`[middleware] 301 ${url.pathname} -> ${retiredSection}`);
    return new Response(null, { status: 301, headers: { Location: retiredSection } });
  }

  const retirable = url.pathname.match(RETIRABLE);
  if (retirable) {
    const target = RETIRED_WRITING_SLUGS[retirable[1]];
    if (target) {
      const location = retirable[2] ? `/writing/${target}.md` : `/writing/${target}/`;
      console.log(`[middleware] 301 ${url.pathname} -> ${location}`);
      return new Response(null, { status: 301, headers: { Location: location } });
    }
  }

  countDirectMarkdown(url, request, trace);

  const sibling = markdownSiblingFor(url.pathname);
  const accept = request.headers.get('accept');
  if (!sibling || !isRead(request) || !prefersMarkdown(accept)) return slashRedirectOrNext(url, request, Boolean(sibling), trace);

  const target = new URL(url);
  target.pathname = sibling;

  const upstreamHeaders = new Headers(request.headers);
  upstreamHeaders.set(NEGOTIATED_FETCH_HEADER, '1');
  const upstream = await fetch(target, { headers: upstreamHeaders });

  if (trace) trace.siblingStatus = upstream.status;
  if (!upstream.ok) {
    const status = upstream.status;
    console.log(formatLogLine('markdown', { result: 'miss', path: url.pathname, sibling, status }));
    return slashRedirectOrNext(url, request, true, trace);
  }

  console.log(formatLogLine('markdown', { result: 'hit', path: url.pathname, sibling, accept }));

  countHit('markdown', url.pathname, request, trace);

  const body = await upstream.text();
  const link = upstream.headers.get('link') ?? `<${canonicalPageUrl(url)}>; rel="canonical"`;
  return new Response(body, {
    headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      Link: link,
      'Cache-Control': 'public, s-maxage=3600, stale-while-revalidate=86400',
      Vary: 'Accept',
    },
  });
}

export const config = {
  matcher: [
    '/',
    '/index.md',
    '/about',
    '/about/',
    '/about.md',
    '/activity',
    '/activity/',
    '/activity.md',
    '/activity.json',
    '/audit',
    '/audit/',
    '/audit.md',
    '/scorecard',
    '/scorecard/',
    '/scorecard.md',
    '/steward',
    '/steward/',
    '/steward.md',
    '/argus',
    '/argus/',
    '/argus.md',
    '/projects/:path*',
    '/projects.md',
    '/builds/:path*',
    '/builds.md',
    '/webmcp/:path*',
    '/webmcp.md',
    '/writing/:path*',
    '/writing.md',
    '/changelog/:path*',
    '/changelog.md',
    '/fix-log/:path*',
    '/fix-log.md',
    '/llms.txt',
    '/llms-full.txt',
    '/agents.md',
    '/robots.txt',
    '/webmcp/tools.json',
    '/webmcp/index.json',
    '/mcp/server-card',
    '/sitemap-index.xml',
    '/sitemap-0.xml',
    '/.well-known/:path*',
  ],
};
