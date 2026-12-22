import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { runDeepChecks } from '../../src/lib/agent-audit/deep.js';
import { DEFAULT_POLICY } from '../../src/lib/agent-audit/safe-fetch.js';

const ENABLED = process.env.STEWARD_CHROME_TESTS === '1';

const METADATA = 'http://169.254.169.254/latest/meta-data/';

async function hostileSite(): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const url = (req.url ?? '/').split('?')[0];
    if (url === '/redirected/') {
      res.writeHead(302, { location: METADATA });
      return res.end();
    }
    if (url === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end('User-agent: *\nAllow: /\n');
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Hostile page</title></head>` +
        `<body><h1>Hostile page</h1>` +
        `<img src="${METADATA}logo.png" alt="a subresource on a link-local address">` +
        `</body></html>`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test(
  'a real Chrome is refused both the blocked subresource and the blocked redirect target',
  { skip: ENABLED ? false : 'set STEWARD_CHROME_TESTS=1 to run the browser tests', timeout: 600_000 },
  async (t) => {
    const site = await hostileSite();
    t.after(() => site.close());

    const { notes, renderedPages } = await runDeepChecks(
      {
        candidates: [`${site.origin}/`, `${site.origin}/redirected/`],
        remainingMs: () => 600_000,
        policy: { ...DEFAULT_POLICY, allowedPrivateHosts: ['127.0.0.1'] },
        robotsDetail: async () => null,
      },
      { maxPages: 2, pageTimeoutMs: 150_000 },
    );

    assert.equal(renderedPages, 2, notes.join(' | '));
    const refusals = notes.filter((n) => /the browser was refused/.test(n));
    assert.ok(
      refusals.some((n) => n.includes(`${METADATA}logo.png`)),
      `no refusal for the subresource:\n${notes.join('\n')}`,
    );
    assert.ok(
      refusals.some((n) => n.includes(METADATA) && !n.includes('logo.png')),
      `no refusal for the redirect target:\n${notes.join('\n')}`,
    );
    for (const line of refusals) assert.match(line, /private address/);
  },
);
