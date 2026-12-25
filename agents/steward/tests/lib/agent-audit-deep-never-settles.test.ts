import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { LIGHTHOUSE_LOAD_WAIT_MS, defaultRunners, runDeepChecks } from '../../src/lib/agent-audit/deep.js';
import { DEFAULT_POLICY } from '../../src/lib/agent-audit/safe-fetch.js';

const ENABLED = process.env.STEWARD_CHROME_TESTS === '1';

const PRODUCTION_WAIT = process.env.STEWARD_PRODUCTION_LOAD_WAIT === '1';
const SLICE_MS = PRODUCTION_WAIT ? 90_000 : 40_000;
const LOAD_WAIT_MS = PRODUCTION_WAIT ? LIGHTHOUSE_LOAD_WAIT_MS : 5_000;

async function neverSettlingSite(): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const url = req.url ?? '/';
    if (url.startsWith('/slow')) {
      setTimeout(() => res.end('ok'), 500);
      return;
    }
    if (url.startsWith('/robots.txt')) {
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end('User-agent: *\nAllow: /\n');
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Never settles</title>` +
        `<meta name="viewport" content="width=device-width,initial-scale=1"></head>` +
        `<body><h1>Never settles</h1><p>A busy page.</p><script>` +
        `setInterval(()=>{const t=performance.now();while(performance.now()-t<80){}},200);` +
        `setInterval(()=>{fetch('/slow?'+Math.random()).catch(()=>{})},300);` +
        `</script></body></html>`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test(
  'a page that never settles still returns Lighthouse scores inside its slice, with the load-timeout warning @slow',
  { skip: ENABLED ? false : 'set STEWARD_CHROME_TESTS=1 to run the browser tests', timeout: 300_000 },
  async (t) => {
    const site = await neverSettlingSite();
    t.after(() => site.close());

    const started = Date.now();
    const { checks, renderedPages } = await runDeepChecks(
      {
        candidates: [`${site.origin}/`],
        remainingMs: () => 600_000,
        policy: { ...DEFAULT_POLICY, allowedPrivateHosts: ['127.0.0.1'] },
        robotsDetail: async () => null,
      },
      { maxPages: 1, pageTimeoutMs: SLICE_MS, runners: PRODUCTION_WAIT ? undefined : defaultRunners(undefined, LOAD_WAIT_MS) },
    );
    const elapsed = Date.now() - started;

    assert.equal(renderedPages, 1);
    const perf = checks.find((c) => c.id === 'lighthouse-performance');
    assert.ok(perf, 'no performance check');
    const notes = (perf.evidence ?? []).map((e) => e.note ?? '');
    assert.ok(perf.status !== 'error', `Lighthouse lost its result: ${notes.join(' | ')}`);
    assert.ok(!notes.some((n) => /exceeded \d+s/.test(n)), notes.join(' | '));
    assert.ok(notes.some((n) => /too slowly/i.test(n)), `no load-timeout warning: ${notes.join(' | ')}`);
    assert.ok(elapsed > LOAD_WAIT_MS, `took ${elapsed} ms, less than the ${LOAD_WAIT_MS} ms load wait`);
    assert.ok(elapsed < SLICE_MS, `took ${elapsed} ms, past the ${SLICE_MS} ms slice`);
    console.log(`never-settling run: ${(elapsed / 1000).toFixed(1)} s of a ${SLICE_MS / 1000} s slice`);
  },
);
