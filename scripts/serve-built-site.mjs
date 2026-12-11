#!/usr/bin/env node

import { createServer } from 'node:http';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import { STARTED_FROM_ENV, registriesFor, removeRecord, writeRecord } from './lib/preview-servers.mjs';
import { RENDER_CONFIG, renderEntryPath } from './lib/render-entry.mjs';

const args = process.argv.slice(2);

const fixtures = args.includes('--fixtures');
if (fixtures) {
  process.env.AGENT_TRAFFIC_FIXTURE = '1';
  process.env.AUDIT_REPORT_FIXTURE = '1';
}

/**
 * @param {string} flag
 * @param {string} fallback
 */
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

const PATH_CONTENT_TYPES = {
  '/.well-known/mcp-server': 'application/json; charset=utf-8',
  '/mcp/server-card': 'application/mcp-server-card+json; charset=utf-8',
  '/.well-known/mcp/server-card.json': 'application/mcp-server-card+json; charset=utf-8',
  '/.well-known/http-message-signatures-directory': 'application/http-message-signatures-directory+json',
  '/.well-known/signature-agent-card': 'application/json; charset=utf-8',
};

const PATH_ALIASES = {
  '/.well-known/ai-catalog.json': '/.well-known/ard.json',
  '/.well-known/mcp/server-card.json': '/mcp/server-card',
};

/**
 * @param {string} pathname
 */
function staticFileFor(pathname) {
  const decoded = PATH_ALIASES[pathname] ?? decodeURIComponent(pathname);
  const relative = normalize(decoded).replace(/^([/\\])+/, '');
  const candidate = resolve(root, relative);

  if (candidate !== root && !candidate.startsWith(root + sep)) return null;

  for (const path of [candidate, `${candidate}.html`, join(candidate, 'index.html')]) {
    try {
      if (statSync(path).isFile()) return path;
    } catch {
    }
  }
  return null;
}

let renderer;
async function render(request) {
  if (!renderer) {
    if (!existsSync(resolve(RENDER_CONFIG))) return new Response('Not found', { status: 404 });
    renderer = (await import(pathToFileURL(renderEntryPath(process.cwd())).href)).default;
  }
  return renderer.fetch(request);
}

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

server.on('error', (/** @type {NodeJS.ErrnoException} */ error) => {
  console.error(`serve-built-site: cannot listen on ${host}:${port}: ${error.code ?? error.message}`);
  process.exit(1);
});

const registries = registriesFor(process.env, process.cwd());

function forget() {
  for (const registry of registries) removeRecord(registry, process.pid);
}

process.once('exit', forget);
for (const [signal, code] of /** @type {const} */ ([['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]])) {
  process.once(signal, () => {
    forget();
    process.exit(code);
  });
}

server.listen(port, host, () => {
  const record = {
    pid: process.pid,
    port,
    host,
    root,
    cwd: process.cwd(),
    startedFrom: process.env[STARTED_FROM_ENV] ?? process.cwd(),
    startedAt: new Date().toISOString(),
    argv: process.argv,
  };
  for (const registry of registries) {
    try {
      writeRecord(registry, record);
    } catch (error) {
      console.error(`serve-built-site: cannot record this server in ${registry}: ${error instanceof Error ? error.message : error}`);
    }
  }
  console.log(`serve-built-site: ${root} on http://${host}:${port} (on-demand routes rendered${fixtures ? ', fixtures on' : ''})`);
});
