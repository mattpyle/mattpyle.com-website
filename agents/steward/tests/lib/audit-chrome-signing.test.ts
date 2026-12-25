import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { MockActivityEnvironment } from '@temporalio/testing';
import { axeCacheForRun, runAxeInChrome, AxeFramesError } from '../../src/lib/axe-chrome.js';
import { runLighthouse } from '../../src/lib/audit-engine.js';
import { SIGNING_KEY_ENV, generateSigningKey, signerFromJwk } from '../../src/lib/agent-audit/request-signing.js';

process.env.STEWARD_SITE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
const { auditLiveUrl } = await import('../../src/activities/scorecard.js');

const ENABLED = process.env.STEWARD_CHROME_TESTS === '1';
const UA = 'steward-audit/test (+https://example.test/steward)';
const baseline = JSON.parse(
  await fs.readFile(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'audit-request-baseline.json'), 'utf8'),
) as { axeColdRequests: number; axeWarmRequests: number; lighthouseRequests: number };

interface Seen {
  path: string;
  signature: string | undefined;
  signatureInput: string | undefined;
}

const html = (body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>t</title><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/site.css"></head><body><main><h1>page</h1>${body}<img src="/mark.svg" width="4" height="4" alt="mark"><script src="/site.js"></script></main></body></html>`;

async function recordingSite(pages: Record<string, string>): Promise<{ origin: string; port: number; seen: Seen[]; close: () => Promise<void> }> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const url = req.url ?? '';
    seen.push({
      path: url,
      signature: req.headers.signature as string | undefined,
      signatureInput: req.headers['signature-input'] as string | undefined,
    });
    const immutable = { 'cache-control': 'public, max-age=31536000, immutable' };
    if (pages[url] !== undefined) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(pages[url]);
    } else if (url === '/site.css') {
      res.writeHead(200, { 'content-type': 'text/css', ...immutable });
      res.end('h1 { color: #222; }');
    } else if (url === '/site.js') {
      res.writeHead(200, { 'content-type': 'text/javascript', ...immutable });
      res.end('window.loaded = true;');
    } else if (url === '/mark.svg') {
      res.writeHead(200, { 'content-type': 'image/svg+xml', ...immutable });
      res.end('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>');
    } else {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return { origin: `http://127.0.0.1:${port}`, port, seen, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

async function tempCache(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'axe-cache-test-'));
}

const withoutFavicon = (seen: Seen[]) => seen.filter(({ path: p }) => p !== '/favicon.ico');

test("the scorecard's axe run signs each request to the audited origin and none elsewhere when the worker holds the key", { skip: !ENABLED, timeout: 120_000 }, async (t) => {
  process.env[SIGNING_KEY_ENV] = JSON.stringify(generateSigningKey().privateJwk);
  t.after(() => delete process.env[SIGNING_KEY_ENV]);
  const other = await recordingSite({});
  const site = await recordingSite({ '/': html(`<img src="http://localhost:${other.port}/elsewhere.svg" alt="">`) });
  try {
    const env = new MockActivityEnvironment();
    await env.run(() =>
      auditLiveUrl(`${site.origin}/`, {
        skipLighthouse: true,
        fetch: (async () => new Response('', { status: 404 })) as typeof fetch,
      }),
    );
  } finally {
    await site.close();
    await other.close();
  }
  const axeRequests = withoutFavicon(site.seen);
  assert.ok(axeRequests.length >= 4, 'axe loaded the page and its three assets');
  const nonces = new Set<string>();
  for (const request of axeRequests) {
    assert.match(request.signatureInput ?? '', /^sig1=\("@method" "@authority" "@path" "signature-agent";key="sig1"\)/, request.path);
    nonces.add(request.signatureInput!.match(/nonce="([^"]+)"/)![1]);
  }
  assert.equal(nonces.size, axeRequests.length, 'each request carries its own signature');
  assert.ok(other.seen.length >= 1, 'axe asked the other origin for its image');
  for (const request of other.seen) assert.equal(request.signature, undefined, `no signature to another origin: ${request.path}`);
});

test("the scorecard's axe run sends no signature when the worker holds no key", { skip: !ENABLED, timeout: 120_000 }, async () => {
  const site = await recordingSite({ '/': html('') });
  const cacheDir = await tempCache();
  try {
    await runAxeInChrome(`${site.origin}/`, new AbortController().signal, { userAgent: UA, signer: null, cacheDir });
  } finally {
    await site.close();
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
  assert.ok(site.seen.length >= 4);
  for (const request of site.seen) assert.equal(request.signature, undefined, request.path);
});

test("a second page's static assets cause no request to the site, and a page's requests stay under the baseline", { skip: !ENABLED, timeout: 120_000 }, async () => {
  const site = await recordingSite({ '/one': html('<p>one</p>'), '/two': html('<p>two</p>') });
  const cacheDir = await tempCache();
  try {
    await runAxeInChrome(`${site.origin}/one`, new AbortController().signal, { userAgent: UA, cacheDir });
    const cold = withoutFavicon(site.seen).length;
    site.seen.length = 0;
    await runAxeInChrome(`${site.origin}/two`, new AbortController().signal, { userAgent: UA, cacheDir });
    const warm = withoutFavicon(site.seen);
    assert.deepEqual(warm.map(({ path: p }) => p), ['/two'], 'only the page itself reaches the site');
    assert.ok(cold <= baseline.axeColdRequests, `a cold axe page sent ${cold} requests, the baseline is ${baseline.axeColdRequests}`);
    assert.ok(warm.length <= baseline.axeWarmRequests, `a warm axe page sent ${warm.length} requests, the baseline is ${baseline.axeWarmRequests}`);
  } finally {
    await site.close();
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
});

test('axe fails for a page that holds an iframe, naming the page, instead of passing', { skip: !ENABLED, timeout: 120_000 }, async () => {
  const inner = await recordingSite({ '/': '<!doctype html><html><head><title>i</title></head><body><button></button></body></html>' });
  const site = await recordingSite({ '/': html(`<iframe title="inner" src="http://localhost:${inner.port}/"></iframe>`) });
  const cacheDir = await tempCache();
  try {
    await assert.rejects(
      runAxeInChrome(`${site.origin}/`, new AbortController().signal, { userAgent: UA, cacheDir }),
      (err: Error) => err instanceof AxeFramesError && err.message === new AxeFramesError(`${site.origin}/`).message,
    );
  } finally {
    await site.close();
    await inner.close();
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
});

const LIGHTHOUSE_FETCHES = ['/robots.txt', '/llms.txt', '/.well-known/ard.json', '/.well-known/ai-catalog.json'];

async function auditWithLighthouse(): Promise<{ site: Seen[]; other: Seen[] }> {
  const other = await recordingSite({});
  const site = await recordingSite({
    '/': html(`<img src="http://localhost:${other.port}/elsewhere.svg" alt="">`),
    '/robots.txt': 'User-agent: *\nAllow: /\n',
    '/llms.txt': '# site\n> about\n',
    '/.well-known/ard.json': '{}',
    '/.well-known/ai-catalog.json': '{}',
  });
  const signer = signerFromJwk(generateSigningKey().privateJwk);
  try {
    await runLighthouse(`${site.origin}/`, new AbortController().signal, {
      flags: { emulatedUserAgent: UA },
      chromeFlags: [`--user-agent=${UA}`],
      signing: { signer, origin: site.origin },
    });
  } finally {
    await site.close();
    await other.close();
  }
  return { site: withoutFavicon(site.seen), other: other.seen };
}

let lighthouseAudit: ReturnType<typeof auditWithLighthouse> | undefined;
const sharedLighthouseAudit = () => (lighthouseAudit ??= auditWithLighthouse());

test("Lighthouse's own Chrome signs each request to the audited origin with its own signature, and none elsewhere @slow", { skip: !ENABLED, timeout: 180_000 }, async () => {
  const { site, other } = await sharedLighthouseAudit();
  const requests = site.filter(({ path: p }) => !LIGHTHOUSE_FETCHES.includes(p));
  assert.ok(requests.some(({ path: p }) => p === '/'), 'the page document was requested');
  const nonces = new Set<string>();
  for (const request of requests) {
    assert.match(request.signatureInput ?? '', /^sig1=\("@method" "@authority" "@path" "signature-agent";key="sig1"\)/, request.path);
    nonces.add(request.signatureInput!.match(/nonce="([^"]+)"/)![1]);
  }
  assert.equal(nonces.size, requests.length, 'no two requests share a signature');
  assert.ok(other.length >= 1, 'Lighthouse asked the other origin for its image');
  for (const request of other) assert.equal(request.signature, undefined, `no signature to another origin: ${request.path}`);
  assert.ok(requests.length <= baseline.lighthouseRequests, `a Lighthouse audit sent ${requests.length} page requests, the baseline is ${baseline.lighthouseRequests}`);
  const allowed = baseline.lighthouseRequests + LIGHTHOUSE_FETCHES.length;
  assert.ok(site.length <= allowed, `a Lighthouse audit sent ${site.length} requests with its own fetches, more than ${allowed}`);
});

test("Lighthouse's own fetches of robots.txt, llms.txt, ard.json and ai-catalog.json carry a signature of their own", { skip: !ENABLED, timeout: 180_000 }, async () => {
  const { site } = await sharedLighthouseAudit();
  const nonces = new Set<string>();
  for (const name of LIGHTHOUSE_FETCHES) {
    const requests = site.filter(({ path: p }) => p === name);
    assert.ok(requests.length >= 1, `${name} was fetched`);
    for (const request of requests) {
      assert.match(request.signatureInput ?? '', /^sig1=\("@method" "@authority" "@path" "signature-agent";key="sig1"\)/, name);
      nonces.add(request.signatureInput!.match(/nonce="([^"]+)"/)![1]);
    }
  }
  assert.ok(nonces.size >= LIGHTHOUSE_FETCHES.length, 'each fetch carries its own signature');
});

test('the first page of a run removes the profile a killed worker left behind', { timeout: 30_000 }, async () => {
  const cacheRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '.cache');
  const stale = path.join(cacheRoot, 'axe-profile-left-by-a-killed-worker');
  await fs.mkdir(stale, { recursive: true });
  const dir = await axeCacheForRun('run-with-a-stale-profile');
  await assert.rejects(fs.stat(stale), /ENOENT/);
  await fs.rm(dir, { recursive: true, force: true });
});

test('the shared cache directory for a run is named for the run and a later run sweeps it', { timeout: 30_000 }, async () => {
  const first = await axeCacheForRun('run-one');
  assert.match(path.basename(first), /^axe-cache-run-one$/);
  await fs.writeFile(path.join(first, 'marker'), 'x');
  const second = await axeCacheForRun('run-two');
  assert.notEqual(first, second);
  await assert.rejects(fs.stat(first), /ENOENT/);
  await fs.rm(second, { recursive: true, force: true });
});

async function hangingSite(): Promise<{ origin: string; close: () => Promise<void> }> {
  const sockets = new Set<import('node:net').Socket>();
  const server = http.createServer(() => {});
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}

const cacheEntries = async (prefix: string) => (await fs.readdir(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '.cache')).catch(() => [])).filter((name) => name.startsWith(prefix));

test("cancelling the axe run or Lighthouse's run ends its Chrome and removes its profile at once", { skip: !ENABLED, timeout: 120_000 }, async () => {
  const site = await hangingSite();
  const cacheDir = await tempCache();
  try {
    for (const [name, prefix, start] of [
      ['axe', 'axe-profile-', (signal: AbortSignal) => runAxeInChrome(`${site.origin}/`, signal, { userAgent: UA, cacheDir })],
      ['Lighthouse', 'chrome-', (signal: AbortSignal) => runLighthouse(`${site.origin}/`, signal, { chromeFlags: [`--user-agent=${UA}`] })],
    ] as const) {
      const before = new Set(await cacheEntries(prefix));
      const controller = new AbortController();
      const run = start(controller.signal);
      run.catch(() => {});
      const deadline = Date.now() + 20_000;
      while ((await cacheEntries(prefix)).every((entry) => before.has(entry)) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
      const started = Date.now();
      controller.abort(new Error(`stop ${name}`));
      await assert.rejects(run, new RegExp(`stop ${name}`));
      const gone = Date.now() + 15_000;
      while ((await cacheEntries(prefix)).some((entry) => !before.has(entry)) && Date.now() < gone) await new Promise((r) => setTimeout(r, 100));
      assert.deepEqual((await cacheEntries(prefix)).filter((entry) => !before.has(entry)), [], `${name}'s profile was left behind`);
      assert.ok(Date.now() - started < 15_000, `${name} took too long to end`);
    }
  } finally {
    await site.close();
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
});
