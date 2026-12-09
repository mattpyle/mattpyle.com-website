#!/usr/bin/env node
/**
 * Serve a production build locally, including the routes that render on demand.
 *
 * A static file server was enough while every page prerendered to a file. /activity and /audit do
 * not — /activity reads the hit store at request time — so a static server answers 404 for two of
 * the routes the accessibility audits cover, and for their `.md` siblings. (/scorecard went back
 * to prerendering on 2026-08-22.) This serves dist/client exactly as before and falls back to the adapter's own render
 * function for anything not on disk, which is the same ordering Vercel uses (`handle: filesystem`
 * first, then the function routes).
 *
 * Deliberately not `vercel dev`: that wants the CLI, a linked project and a login, and this has to
 * run on a CI runner and on Matt's machine with neither. Deliberately not `astro preview` either:
 * the Vercel adapter rejects it outright (see playwright.config.ts).
 *
 * RESTART IT AFTER A REBUILD. Static files are read from disk per request, but the adapter's
 * render function is imported once and held in memory, so a rebuild mid-session leaves this
 * serving the previous build's HTML against the new build's asset hashes — which looks like the
 * page lost its stylesheet, not like a stale server.
 *
 * Usage:
 *   node scripts/serve-built-site.mjs [--fixtures] [--port 4321] [--root dist/client] [--host 127.0.0.1]
 *
 * /build-stamp.txt is the build stamp as it was when THIS process started, not the file as it is
 * now. After a rebuild the file on disk is new while this process still holds the old render
 * function, so serving the file would let a stale orphan pass for current. The a11y suite compares
 * what a server answers with the file on disk (tests/a11y/global-setup.ts). 404 when the build had
 * no stamp at startup.
 *
 * --fixtures sets AGENT_TRAFFIC_FIXTURE=1 and AUDIT_REPORT_FIXTURE=1 for this process, so
 * /activity renders canned traffic tables and /audit?url=... renders a canned report. Without the
 * flag, whatever the environment holds applies. See src/lib/agent-traffic.mjs and
 * src/lib/audit-fixture.mjs.
 */

import { createServer } from 'node:http';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import { RENDER_CONFIG, renderEntryPath } from './lib/render-entry.mjs';

const args = process.argv.slice(2);

const fixtures = args.includes('--fixtures');
if (fixtures) {
  process.env.AGENT_TRAFFIC_FIXTURE = '1';
  process.env.AUDIT_REPORT_FIXTURE = '1';
}

/** @param {string} flag @param {string} fallback */
function option(flag, fallback) {
  const index = args.indexOf(flag);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}

const port = Number(option('--port', option('-l', '4321')));
const host = option('--host', '127.0.0.1');
const root = resolve(option('--root', join('dist', 'client')));

if (!existsSync(root)) {
  console.error(`serve-built-site: no build at ${root} — run \`npm run build\` first.`);
  process.exit(1);
}

/** The stamp `npm run build` wrote, read once. Null when there was none at startup. */
const bootStamp = (() => {
  try {
    return readFileSync(join(root, 'build-stamp.txt'), 'utf8');
  } catch {
    return null;
  }
})();

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.mp4': 'video/mp4',
};

/**
 * Content types for files with no extension, keyed by request path.
 *
 * Each entry mirrors the header vercel.json sets for the same path. `/.well-known/mcp-server` is a
 * JSON document whose path the discovery draft fixes without a suffix, so extension lookup lands on
 * `application/octet-stream` and an audit run against a local build would read a different content
 * type from the one production serves. The Server Card paths are here for the other half of that
 * problem: one of them is extension-less too, and both carry a media type
 * (`application/mcp-server-card+json`) that no extension maps to, so the `.json` path would
 * otherwise read as plain `application/json` locally and as the card media type on production —
 * exactly the difference a client negotiating with `Accept` acts on. Keep this in step with
 * vercel.json's headers.
 */
const PATH_CONTENT_TYPES = {
  '/.well-known/mcp-server': 'application/json; charset=utf-8',
  '/mcp/server-card': 'application/mcp-server-card+json; charset=utf-8',
  '/.well-known/mcp/server-card.json': 'application/mcp-server-card+json; charset=utf-8',
  '/.well-known/http-message-signatures-directory': 'application/http-message-signatures-directory+json',
  '/.well-known/signature-agent-card': 'application/json; charset=utf-8',
};

/**
 * Request paths served from another path's file, mirroring vercel.json's `rewrites`.
 *
 * Two entries, both aliases rather than second files on purpose, and for the same reason: two files
 * would be two places for one document to drift.
 *
 * `/.well-known/ai-catalog.json` is the ARD predecessor path, and the measured clients
 * (Cloudflare's scanner, Hugging Face's `hf discover`) resolve only the old name.
 *
 * `/.well-known/mcp/server-card.json` is the Server Card's scanner path. The card's canonical
 * location is `/mcp/server-card`, which is what SEP-2127 reserves and what the catalogue points at;
 * discovery.md argues against `.well-known` for a server card explicitly, on the grounds that a
 * card is application-level rather than site-wide metadata. The alias is published anyway because
 * isitagentready.com's check still probes only `.well-known` paths, and which path a client reaches
 * for is the measurement this site exists to take.
 *
 * Nothing is written under public/.well-known for either, so a local build would 404 the paths that
 * production answers unless this map exists. Keep it in step with vercel.json's rewrites.
 */
const PATH_ALIASES = {
  '/.well-known/ai-catalog.json': '/.well-known/ard.json',
  '/.well-known/mcp/server-card.json': '/mcp/server-card',
};

/**
 * The file a URL path maps to, or null. Mirrors `serve`'s resolution order, which is what the
 * audits have been reading all along: exact file, then `.html`, then `index.html`. An aliased path
 * resolves against the path it points at, which is how production answers it too.
 *
 * @param {string} pathname
 */
function staticFileFor(pathname) {
  const decoded = PATH_ALIASES[pathname] ?? decodeURIComponent(pathname);
  const relative = normalize(decoded).replace(/^([/\\])+/, '');
  const candidate = resolve(root, relative);

  // Path traversal: a request for /../.env must not escape the build directory.
  if (candidate !== root && !candidate.startsWith(root + sep)) return null;

  for (const path of [candidate, `${candidate}.html`, join(candidate, 'index.html')]) {
    try {
      if (statSync(path).isFile()) return path;
    } catch {
      // Not there; try the next shape.
    }
  }
  return null;
}

/** The adapter's fetch handler, imported once, lazily: a static-only build has none. */
let renderer;
async function render(request) {
  if (!renderer) {
    if (!existsSync(resolve(RENDER_CONFIG))) return new Response('Not found', { status: 404 });
    renderer = (await import(pathToFileURL(renderEntryPath(process.cwd())).href)).default;
  }
  return renderer.fetch(request);
}

/** A Node request as a web Request, so the adapter entry can be called directly. */
function toWebRequest(nodeRequest, origin) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(nodeRequest.headers)) {
    if (Array.isArray(value)) for (const item of value) headers.append(key, item);
    else if (value !== undefined) headers.set(key, value);
  }
  const hasBody = !['GET', 'HEAD'].includes(nodeRequest.method ?? 'GET');
  return new Request(new URL(nodeRequest.url ?? '/', origin), {
    method: nodeRequest.method,
    headers,
    ...(hasBody ? { body: nodeRequest, duplex: 'half' } : {}),
  });
}

const server = createServer(async (request, response) => {
  const origin = `http://localhost:${port}`;
  const { pathname } = new URL(request.url ?? '/', origin);

  if (pathname === '/build-stamp.txt') {
    response.writeHead(bootStamp === null ? 404 : 200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    response.end(bootStamp ?? 'no build stamp at startup');
    return;
  }

  const file = staticFileFor(pathname);
  if (file) {
    const headers = {
      'Content-Type':
        PATH_CONTENT_TYPES[pathname] ??
        CONTENT_TYPES[extname(file).toLowerCase()] ??
        'application/octet-stream',
      'Cache-Control': 'no-store',
    };
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '');
    const { size } = statSync(file);
    const start = Number(range?.[1]);
    if (range && start < size) {
      const end = Math.min(Number(range[2] || size - 1), size - 1);
      response.writeHead(206, {
        ...headers,
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Content-Length': end - start + 1,
      });
      createReadStream(file, { start, end }).pipe(response);
      return;
    }
    response.writeHead(200, { ...headers, 'Accept-Ranges': 'bytes', 'Content-Length': size });
    createReadStream(file).pipe(response);
    return;
  }

  try {
    const rendered = await render(toWebRequest(request, origin));

    // A miss gets the built 404 page with the 404 status, which is what Vercel does with
    // dist/client/404.html. A 404 that carries its own body is a route's answer and is relayed.
    const notFoundPage = rendered.status === 404 && !rendered.body ? staticFileFor('/404.html') : null;
    if (notFoundPage) {
      response.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      createReadStream(notFoundPage).pipe(response);
      return;
    }

    const headers = Object.fromEntries(rendered.headers.entries());
    response.writeHead(rendered.status, headers);
    if (rendered.body) {
      for await (const chunk of rendered.body) response.write(chunk);
    }
    response.end();
  } catch (error) {
    console.error(`serve-built-site: render failed for ${pathname}:`, error);
    response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('render failed');
  }
});

// 127.0.0.1, not the wildcard bind, for the same reason agents/steward/src/lib/serve.ts:99 gives:
// "this serves an unpublished draft. It should not be reachable from the network even for the
// seconds the audit takes." Here it is a SHOW_DRAFTS build, whose index pages enumerate every
// draft, so the wildcard bind hands the whole set to anyone scanning the subnet for the port.
// --host exists for the rare case where a LAN device (a phone on the same wifi) must reach it.
server.listen(port, host, () => {
  console.log(`serve-built-site: ${root} on http://${host}:${port} (on-demand routes rendered${fixtures ? ', fixtures on' : ''})`);
});
