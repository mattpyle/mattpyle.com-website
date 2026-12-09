import http from 'node:http';
import { realpath as realpathCallback } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { promisify } from 'node:util';

const nativeRealpath = promisify(realpathCallback.native);

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml',
  '.md': 'text/markdown; charset=utf-8',
};

export interface StaticServer {
  /** e.g. `http://127.0.0.1:53124` — no trailing slash. */
  origin: string;
  port: number;
  close(): Promise<void>;
}

function decodeRequestPath(url: string): string | null {
  try {
    return decodeURIComponent(url.split('?')[0]);
  } catch {
    return null;
  }
}

async function firstContainedFile(realRoot: string, attempts: string[]): Promise<string | null> {
  for (const attempt of attempts) {
    try {
      const st = await fs.stat(attempt);
      if (!st.isFile()) continue;
      const real = await nativeRealpath(attempt);
      if (real.startsWith(realRoot + path.sep)) return attempt;
    } catch {
    }
  }
  return null;
}

async function resolveFile(root: string, realRoot: string, decoded: string): Promise<string | null> {
  const candidate = path.resolve(root, '.' + path.posix.normalize(decoded));
  if (candidate === root) return firstContainedFile(realRoot, [path.join(root, 'index.html')]);
  if (!candidate.startsWith(root + path.sep)) return null;
  return firstContainedFile(realRoot, [candidate, path.join(candidate, 'index.html'), candidate + '.html']);
}

async function respond(root: string, realRoot: string, req: http.IncomingMessage, res: http.ServerResponse) {
  const decoded = decodeRequestPath(req.url ?? '/');
  if (decoded === null) {
    res.writeHead(400, { 'content-type': 'text/plain' });
    res.end('Bad request');
    return;
  }
  const file = await resolveFile(root, realRoot, decoded);
  if (!file) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not found');
    return;
  }
  try {
    const body = await fs.readFile(file);
    res.writeHead(200, {
      'content-type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
      'content-length': body.length,
    });
    res.end(body);
  } catch {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end('Read error');
  }
}

export async function serveStatic(rootDir: string): Promise<StaticServer> {
  const root = path.resolve(rootDir);
  const realRoot = await nativeRealpath(root);

  const server = http.createServer((req, res) => {
    respond(root, realRoot, req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
      res.end();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const { port } = server.address() as AddressInfo;

  return {
    origin: `http://127.0.0.1:${port}`,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
