import http from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Client } from '@temporalio/client';
import { createAuditMcpServer, SERVER_NAME, SERVER_VERSION } from './audit-server.js';
import { log } from '../lib/logger.js';

export interface McpHttpServer {
  port: number;
  close(): Promise<void>;
}

export const MCP_PATH = '/mcp';

export const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

export function hostIsAllowed(hostHeader: string | undefined, allowed: string[]): boolean {
  if (!hostHeader) return false;
  let hostname: string;
  try {
    hostname = new URL(`http://${hostHeader}`).hostname;
  } catch {
    return false;
  }
  return allowed.includes(hostname);
}

export async function startMcpHttpServer(options: {
  client: Client;
  host: string;
  port: number;
  allowedHosts?: string[];
}): Promise<McpHttpServer> {
  const allowedHosts = [...LOOPBACK_HOSTS, ...(options.allowedHosts ?? [])];
  const httpServer = http.createServer((req, res) => {
    void handle(req, res, options.client, allowedHosts);
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(options.port, options.host, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  const address = httpServer.address();
  const port = typeof address === 'object' && address ? address.port : options.port;
  log.info(
    { server: SERVER_NAME, version: SERVER_VERSION, host: options.host, port, path: MCP_PATH, allowedHosts },
    'MCP server listening',
  );

  return {
    port,
    close: () =>
      new Promise<void>((resolve, reject) =>
        httpServer.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

async function handle(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  client: Client,
  allowedHosts: string[],
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');

  if (!hostIsAllowed(req.headers.host, allowedHosts)) {
    log.warn({ host: req.headers.host, path: url.pathname }, 'MCP request refused: Host not allowed');
    res.writeHead(403, { 'content-type': 'application/json' });
    res.end(
      `${JSON.stringify({
        jsonrpc: '2.0',
        error: { code: -32000, message: `Invalid Host: ${req.headers.host ?? '(missing)'}` },
        id: null,
      })}\n`,
    );
    return;
  }

  if (url.pathname === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(`${JSON.stringify({ ok: true, server: SERVER_NAME, version: SERVER_VERSION })}\n`);
    return;
  }

  if (url.pathname !== MCP_PATH) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(`${JSON.stringify({ error: `not found — the MCP endpoint is ${MCP_PATH}` })}\n`);
    return;
  }

  const server = createAuditMcpServer(client);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  res.on('close', () => {
    void transport.close();
    void server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res);
  } catch (err) {
    log.error({ err, path: url.pathname }, 'MCP request failed');
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(`${JSON.stringify({ error: 'internal error' })}\n`);
    }
  }
}
