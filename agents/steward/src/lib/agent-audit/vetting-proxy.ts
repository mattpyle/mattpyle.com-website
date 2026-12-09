import http from 'node:http';
import net from 'node:net';
import type stream from 'node:stream';
import type { AddressInfo } from 'node:net';
import { pinnedLookup, type PinnedAddress } from './pinning.js';
import { BlockedTargetError, vetConnectableUrl, type FetchPolicy } from './safe-fetch.js';

const CLOSE_TIMEOUT_MS = 5_000;

export interface BlockedRequest {
  /** The absolute URL for a plain request, or `https://host:port` for a tunnel. */
  url: string;
  reason: string;
}

export interface VettingProxy {
  port: number;
  chromeFlags: string[];
  chromeOptions: string[];
  readonly blocked: BlockedRequest[];
  close(): Promise<void>;
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function forwardableHeaders(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!HOP_BY_HOP.has(key.toLowerCase()) && value !== undefined) out[key] = value;
  }
  return out;
}

function refusalReason(err: unknown): string {
  return err instanceof BlockedTargetError ? err.reason : err instanceof Error ? err.message : String(err);
}

export async function startVettingProxy(policy: FetchPolicy): Promise<VettingProxy> {
  const blocked: BlockedRequest[] = [];
  const server = http.createServer();
  server.keepAliveTimeout = 5_000;

  const sockets = new Set<stream.Duplex>();
  const track = (socket: stream.Duplex): void => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  };

  server.on('request', (req, res) => {
    track(req.socket);
    void handlePlain(req, res, policy, blocked);
  });
  server.on('connect', (req, socket, head) => {
    track(socket);
    void handleTunnel(req, socket, head, policy, blocked, track);
  });
  server.on('clientError', (_err, socket) => socket.destroy());

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;

  const flags = [
    `proxy-server=http://127.0.0.1:${port}`,
    'proxy-bypass-list=<-loopback>',
    'force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  ];

  return {
    port,
    chromeFlags: flags.map((f) => `--${f}`),
    chromeOptions: flags,
    blocked,
    close: () =>
      new Promise<void>((resolve) => {
        let settled = false;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };

        const destroyAll = (): void => {
          for (const socket of sockets) socket.destroy();
          sockets.clear();
        };

        const timer = setTimeout(() => {
          destroyAll();
          finish();
        }, CLOSE_TIMEOUT_MS);
        timer.unref();

        destroyAll();
        server.closeAllConnections();
        server.close(() => finish());
      }),
  };
}

async function handlePlain(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  policy: FetchPolicy,
  blocked: BlockedRequest[],
): Promise<void> {
  const target = req.url ?? '';
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    refuse(res, target, 'the proxy was sent a request that is not an absolute URL', blocked);
    return;
  }

  let pinned: PinnedAddress[] | null;
  try {
    pinned = await vetConnectableUrl(url.href, policy);
  } catch (err) {
    refuse(res, url.href, refusalReason(err), blocked);
    return;
  }

  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  const upstream = http.request(
    {
      host: url.hostname,
      port,
      method: req.method,
      path: `${url.pathname}${url.search}`,
      headers: forwardableHeaders(req.headers),
      agent: false,
      ...(pinned ? { lookup: pinnedLookup(pinned) } : {}),
    },
    (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, forwardableHeaders(upRes.headers));
      upRes.pipe(res);
    },
  );
  upstream.on('error', (err) => {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
    res.end(`audit proxy: upstream error for ${url.href}: ${err.message}`);
  });
  req.pipe(upstream);
}

async function handleTunnel(
  req: http.IncomingMessage,
  socket: stream.Duplex,
  head: Buffer,
  policy: FetchPolicy,
  blocked: BlockedRequest[],
  track: (socket: stream.Duplex) => void,
): Promise<void> {
  const authority = req.url ?? '';
  let url: URL;
  try {
    url = new URL(`https://${authority}`);
  } catch {
    refuseTunnel(socket, `https://${authority}`, 'the proxy was sent an unparseable CONNECT target', blocked);
    return;
  }

  let pinned: PinnedAddress[] | null;
  try {
    pinned = await vetConnectableUrl(url.href, policy);
  } catch (err) {
    refuseTunnel(socket, url.href, refusalReason(err), blocked);
    return;
  }

  const upstream = net.connect({
    host: url.hostname,
    port: Number(url.port || 443),
    ...(pinned ? { lookup: pinnedLookup(pinned) } : {}),
  });
  track(upstream);
  upstream.on('connect', () => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length > 0) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on('error', () => socket.destroy());
  upstream.on('close', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
  socket.on('close', () => upstream.destroy());
}

function refuse(res: http.ServerResponse, url: string, reason: string, blocked: BlockedRequest[]): void {
  blocked.push({ url, reason });
  res.writeHead(403, { 'content-type': 'text/plain' });
  res.end(`audit proxy refused ${url}: ${reason}`);
}

function refuseTunnel(socket: stream.Duplex, url: string, reason: string, blocked: BlockedRequest[]): void {
  blocked.push({ url, reason });
  socket.write('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  socket.destroy();
}
