import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { hostIsAllowed, LOOPBACK_HOSTS } from '../mcp/http.js';
import {
  CONSOLE_APPROVE_REASON,
  FindingVerdictError,
  type FindingVerdictRequest,
  type FindingVerdictResult,
} from '../lib/finding-verdict.js';
import { isFindingSlug } from '../lib/findings.js';
import { FixRefused } from '../lib/finding-fix.js';
import { VerifyRefused } from '../lib/finding-verify.js';
import { type FixStarted, type VerifyLaunched } from '../lib/finding-actions.js';
import type { FindingsModel } from './findings-model.js';
import { escapeHtml } from '../lib/html.js';
import { renderMessage } from './message-page.js';

export interface ConsoleServerOptions {
  port: number;
  loadFindings: () => Promise<FindingsModel>;
  sendVerdict: (request: FindingVerdictRequest) => Promise<FindingVerdictResult>;
  runFix: (site: string, key: string) => Promise<FixStarted>;
  runVerify: (site: string, key: string) => Promise<VerifyLaunched>;
  timeZone: string;
  webUi: string;
  namespace: string;
  fontsDir?: string | null;
  commit: string;
  behindMaster: boolean;
  spawnReplacement: (port: number) => void;
  exitProcess: () => void;
}

export interface ConsoleServer {
  port: number;
  url: string;
  token: string;
  close(): Promise<void>;
}

export const CONSOLE_HOST = '127.0.0.1';

export const CONSOLE_FONTS = ['ibm-plex-sans-latin-e2291e84.woff2', 'ibm-plex-sans-latin-ext-d160e209.woff2'] as const;

const ASSETS: Record<string, { file: string; type: string; cache: string }> = {
  '/findings': { file: 'findings.html', type: 'text/html; charset=utf-8', cache: 'no-store' },
  '/findings.css': { file: 'findings.css', type: 'text/css; charset=utf-8', cache: 'no-store' },
  '/findings.js': { file: 'findings.js', type: 'text/javascript; charset=utf-8', cache: 'no-store' },
  '/icons/steward-console.svg': { file: 'icons/steward-console.svg', type: 'image/svg+xml', cache: 'max-age=86400' },
  '/icons/mattpyle-com-16.png': { file: 'icons/mattpyle-com-16.png', type: 'image/png', cache: 'max-age=86400' },
  '/icons/temporal-io.svg': { file: 'icons/temporal-io.svg', type: 'image/svg+xml', cache: 'max-age=86400' },
};
const ASSETS_DIR = new URL('./assets/', import.meta.url);

const REDIRECTS = new Set(['/', '/finding', '/finding/', '/findings/']);

const RESTART_EXIT_MS = 2000;

const MAX_BODY_BYTES = 16 * 1024;
const MAX_REASON_CHARS = 2000;

const HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'content-security-policy':
    "default-src 'none'; style-src 'self'; font-src 'self'; connect-src 'self'; img-src 'self'; script-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'same-origin',
};

class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const UNEXPECTED = 'The console could not complete the request. Its terminal shows why.';

function tokensMatch(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Refused(413, 'The request is larger than the console accepts.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function fontsPresent(dir: string | null | undefined): Promise<boolean> {
  if (!dir) return false;
  try {
    await Promise.all(CONSOLE_FONTS.map((name) => fs.access(path.join(dir, name))));
    return true;
  } catch {
    return false;
  }
}

export async function startConsoleServer(options: ConsoleServerOptions): Promise<ConsoleServer> {
  const token = crypto.randomBytes(32).toString('base64url');
  const fonts = await fontsPresent(options.fontsDir);
  const assets = new Map<string, Buffer>();
  for (const [route, asset] of Object.entries(ASSETS)) {
    let bytes = await fs.readFile(new URL(asset.file, ASSETS_DIR));
    if (route === '/findings') {
      const values: Record<string, string> = { TIME_ZONE: options.timeZone, WEB_UI: options.webUi, NAMESPACE: options.namespace };
      bytes = Buffer.from(bytes.toString('utf8').replace(/\{\{([A-Z_]+)\}\}/g, (all, name: string) => (name in values ? escapeHtml(values[name]) : all)));
    }
    assets.set(route, bytes);
  }

  const send = (res: http.ServerResponse, status: number, html: string, extra: Record<string, string> = {}) => {
    res.writeHead(status, { ...HEADERS, ...extra });
    res.end(html);
  };
  const message = (res: http.ServerResponse, status: number, title: string, text: string) =>
    send(res, status, renderMessage(title, text));

  const guardedFields = async (req: http.IncomingMessage, what: string): Promise<(name: string) => string> => {
    if (req.headers.origin !== `http://${req.headers.host}`) {
      throw new Refused(403, `Refused: the request's Origin (${req.headers.origin ?? 'none'}) is not this console.`);
    }
    if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) {
      throw new Refused(415, `Refused: ${what} posts application/json.`);
    }
    const raw = await readBody(req);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Refused(400, 'Refused: the body is not JSON.');
    }
    const object = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
    const fields = (name: string) => (typeof object[name] === 'string' ? (object[name] as string) : '');
    if (!tokensMatch(fields('token'), token)) {
      throw new Refused(403, "Refused: the request does not carry this console's token. Reload /findings and try again.");
    }
    return fields;
  };

  const decide = async (req: http.IncomingMessage): Promise<FindingVerdictResult> => {
    const fields = await guardedFields(req, 'the verdict');
    const site = fields('site');
    const key = fields('key');
    const status = fields('verdict');
    if (!isFindingSlug(site) || !isFindingSlug(key)) throw new Refused(400, 'Refused: the site or key is not a finding slug.');
    if (status !== 'approved' && status !== 'rejected') throw new Refused(400, 'Refused: the verdict is approve or reject.');
    const typed = fields('reason').trim();
    if (typed.length > MAX_REASON_CHARS) throw new Refused(400, `Refused: the reason is over ${MAX_REASON_CHARS} characters.`);
    if (status === 'rejected' && !typed) throw new Refused(400, 'A reject needs a reason: say why.');
    const reason = typed || CONSOLE_APPROVE_REASON;

    try {
      return await options.sendVerdict({ site, key, status, reason });
    } catch (err) {
      if (err instanceof FindingVerdictError) throw new Refused(409, err.message);
      throw err;
    }
  };

  const run = async (req: http.IncomingMessage, verb: string): Promise<unknown> => {
    const fields = await guardedFields(req, `the ${verb} run`);
    try {
      const site = fields('site');
      const key = fields('key');
      if (!isFindingSlug(site) || !isFindingSlug(key)) throw new Refused(400, 'Refused: the site or key is not a finding slug.');
      console.error('steward console: run %s %s/%s', verb, site, key);
      return await (verb === 'fix' ? options.runFix(site, key) : options.runVerify(site, key));
    } catch (err) {
      if (err instanceof FixRefused || err instanceof VerifyRefused) throw new Refused(409, err.message);
      throw err;
    }
  };

  const sendJson = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { ...HEADERS, 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  };

  let listenPort = options.port;
  const route = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    if (!hostIsAllowed(req.headers.host, LOOPBACK_HOSTS)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`Invalid Host: ${req.headers.host ?? '(missing)'}\n`);
      return;
    }
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';

    if (REDIRECTS.has(url.pathname) && method === 'GET') {
      res.writeHead(302, { location: '/findings', 'cache-control': 'no-store' });
      res.end();
      return;
    }
    const asset = ASSETS[url.pathname];
    if (asset && method === 'GET') {
      res.writeHead(200, { ...HEADERS, 'content-type': asset.type, 'cache-control': asset.cache });
      res.end(assets.get(url.pathname));
      return;
    }
    if (url.pathname === '/api/findings') {
      if (method !== 'GET') throw new Refused(405, 'The findings endpoint takes GET only.');
      sendJson(res, 200, { ...(await options.loadFindings()), token, commit: options.commit, behindMaster: options.behindMaster });
      return;
    }
    if (url.pathname === '/api/commit') {
      if (method !== 'GET') throw new Refused(405, 'The commit endpoint takes GET only.');
      sendJson(res, 200, { commit: options.commit, behindMaster: options.behindMaster, token });
      return;
    }
    if (url.pathname === '/api/verdict') {
      if (method !== 'POST') throw new Refused(405, 'The verdict endpoint takes POST only.');
      sendJson(res, 200, await decide(req));
      return;
    }
    const verb = /^\/api\/run\/(fix|verify)$/.exec(url.pathname)?.[1];
    if (verb) {
      if (method !== 'POST') throw new Refused(405, `The ${verb} endpoint takes POST only.`);
      sendJson(res, 200, await run(req, verb));
      return;
    }
    if (url.pathname === '/api/restart') {
      if (method !== 'POST') throw new Refused(405, 'The restart endpoint takes POST only.');
      await guardedFields(req, 'the restart');
      options.spawnReplacement(listenPort);
      let leaving = false;
      const leave = () => {
        if (leaving) return;
        leaving = true;
        clearTimeout(timer);
        void closeServer()
          .catch(() => {})
          .finally(() => options.exitProcess());
      };
      const timer = setTimeout(leave, RESTART_EXIT_MS);
      timer.unref?.();
      res.once('finish', leave);
      res.once('close', leave);
      sendJson(res, 200, { restarting: true });
      return;
    }
    const font = /^\/fonts\/([a-z0-9-]+\.woff2)$/.exec(url.pathname)?.[1];
    if (font && method === 'GET' && fonts && (CONSOLE_FONTS as readonly string[]).includes(font)) {
      const bytes = await fs.readFile(path.join(options.fontsDir as string, font));
      res.writeHead(200, { 'content-type': 'font/woff2', 'cache-control': 'max-age=86400' });
      res.end(bytes);
      return;
    }
    message(res, 404, 'not found', `Nothing at ${url.pathname}. The findings page is /findings.`);
  };

  const closeServer = () =>
    new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close((err) => (err ? reject(err) : resolve()));
    });

  const server = http.createServer((req, res) => {
    route(req, res).catch((err: unknown) => {
      if (!(err instanceof Refused)) console.error('steward console: %s %s failed:', req.method ?? 'GET', req.url ?? '/', err);
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const text = err instanceof Refused ? err.message : UNEXPECTED;
      if (req.url?.startsWith('/api/')) sendJson(res, err instanceof Refused ? err.status : 502, { error: text });
      else if (err instanceof Refused) message(res, err.status, 'refused', text);
      else message(res, 502, 'error', text);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, CONSOLE_HOST, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : options.port;
  listenPort = port;

  return { port, url: `http://${CONSOLE_HOST}:${port}/findings`, token, close: closeServer };
}
