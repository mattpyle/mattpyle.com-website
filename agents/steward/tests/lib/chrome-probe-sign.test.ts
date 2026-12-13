import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { openChromeProbe } from '../../src/lib/chrome-probe.js';
import { generateSigningKey, signerFromJwk } from '../../src/lib/agent-audit/request-signing.js';

const ENABLED = process.env.STEWARD_CHROME_TESTS === '1';

interface Seen {
  path: string;
  signatureInput: string | undefined;
  signature: string | undefined;
}

async function recordingServer(page: (port: number) => string): Promise<{ origin: string; port: number; seen: Seen[]; close: () => Promise<void> }> {
  const seen: Seen[] = [];
  let port = 0;
  const server = http.createServer((req, res) => {
    seen.push({
      path: req.url ?? '',
      signatureInput: req.headers['signature-input'] as string | undefined,
      signature: req.headers.signature as string | undefined,
    });
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(page(port));
    } else if (req.url === '/old.css') {
      res.writeHead(302, { location: '/new.css' });
      res.end();
    } else {
      res.writeHead(200, { 'content-type': req.url?.endsWith('.css') ? 'text/css' : 'image/svg+xml' });
      res.end(req.url?.endsWith('.css') ? 'main { color: black; }' : '<svg xmlns="http://www.w3.org/2000/svg"/>');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  return { origin: `http://127.0.0.1:${port}`, port, seen, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

test('the probe signs each request to the checked origin for its own path, and nothing elsewhere', { skip: !ENABLED, timeout: 120_000 }, async () => {
  const other = await recordingServer(() => '');
  const site = await recordingServer(
    () => `<!doctype html><html><head><link rel="stylesheet" href="/old.css"></head>
<body><main>page</main><img src="http://localhost:${other.port}/elsewhere.svg"></body></html>`,
  );
  const signer = signerFromJwk(generateSigningKey().privateJwk);
  const probe = await openChromeProbe({ userAgent: 'steward-test', signer, settle: { minMs: 0, quietMs: 0, maxMs: 500 } });
  try {
    await probe.evaluate(`${site.origin}/`, 'document.querySelector("main").textContent', { width: 800, height: 600 });
  } finally {
    await probe.close();
    await site.close();
    await other.close();
  }

  const paths = site.seen.map(({ path }) => path).filter((path) => path !== '/favicon.ico');
  assert.deepEqual(paths, ['/', '/old.css', '/new.css']);
  for (const request of site.seen) {
    assert.match(request.signatureInput ?? '', /^sig1=\("@method" "@authority" "@path" "signature-agent";key="sig1"\)/, request.path);
    assert.match(request.signature ?? '', /^sig1=:/, request.path);
  }
  assert.equal(new Set(site.seen.map(({ signature }) => signature)).size, site.seen.length, 'each request carries its own signature');
  assert.deepEqual(other.seen.map(({ path }) => path), ['/elsewhere.svg']);
  assert.equal(other.seen[0].signature, undefined);
  assert.equal(other.seen[0].signatureInput, undefined);
});
