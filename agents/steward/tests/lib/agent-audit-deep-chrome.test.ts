import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { defaultRunners, runDeepChecks, type DeepRunners } from '../../src/lib/agent-audit/deep.js';
import { DEFAULT_POLICY } from '../../src/lib/agent-audit/safe-fetch.js';

const ENABLED = process.env.STEWARD_CHROME_TESTS === '1';

const METADATA = 'http://169.254.169.254/latest/meta-data/';

type Refused = { url: string; reason: string }[];

function runnersThatRecordRefusals(refusedTo: Map<string, Refused>): DeepRunners {
  const real = defaultRunners();
  const recorded = <T>(browser: string, run: (...args: Parameters<DeepRunners['axe']>) => Promise<T>) =>
    async (...args: Parameters<DeepRunners['axe']>): Promise<T> => {
      const [url, , proxy] = args;
      const before = proxy.blocked.length;
      try {
        return await run(...args);
      } finally {
        refusedTo.set(`${browser} ${new URL(url).pathname}`, proxy.blocked.slice(before));
      }
    };
  return { axe: recorded('axe', real.axe), lighthouse: recorded('Lighthouse', real.lighthouse) };
}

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
  'a real Chrome is refused both the blocked subresource and the blocked redirect target @slow',
  { skip: ENABLED ? false : 'set STEWARD_CHROME_TESTS=1 to run the browser tests', timeout: 600_000 },
  async (t) => {
    const site = await hostileSite();
    t.after(() => site.close());

    const refusedTo = new Map<string, Refused>();
    const { notes, renderedPages } = await runDeepChecks(
      {
        candidates: [`${site.origin}/`, `${site.origin}/redirected/`],
        remainingMs: () => 600_000,
        policy: { ...DEFAULT_POLICY, allowedPrivateHosts: ['127.0.0.1'] },
        robotsDetail: async () => null,
      },
      { maxPages: 2, pageTimeoutMs: 150_000, runners: runnersThatRecordRefusals(refusedTo) },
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

    for (const [page, target] of [['/', `${METADATA}logo.png`], ['/redirected/', METADATA]]) {
      for (const browser of ['axe', 'Lighthouse']) {
        const refused = refusedTo.get(`${browser} ${page}`) ?? [];
        assert.ok(
          refused.some(({ url, reason }) => url === target && /private address/.test(reason)),
          `${browser} on ${page} was not refused ${target}: ${JSON.stringify(refused)}`,
        );
      }
    }
  },
);
