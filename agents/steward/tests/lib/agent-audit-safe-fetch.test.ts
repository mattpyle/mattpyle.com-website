import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import dns from 'node:dns/promises';
import dnsCallback from 'node:dns';
import type { AddressInfo } from 'node:net';
import { assembleResult, AUDIT_AGENT_TOKEN, TOOL_NAME, TOOL_VERSION } from '../../src/lib/agent-audit/checks.js';
import {
  assertConnectableUrl,
  AUDIT_USER_AGENT,
  AUDIT_VERSION,
  BlockedTargetError,
  BudgetExhaustedError,
  DEFAULT_POLICY,
  SafeFetcher,
} from '../../src/lib/agent-audit/safe-fetch.js';

interface Mock {
  origin: string;
  host: string;
  port: number;
  connections: number;
  close: () => Promise<void>;
}

async function mockServerOn(host: string, port: number, handler: http.RequestListener): Promise<Mock> {
  const server = http.createServer(handler);
  const state = { connections: 0 };
  server.on('connection', () => {
    state.connections++;
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const bound = (server.address() as AddressInfo).port;
  return {
    origin: `http://${host}:${bound}`,
    host,
    port: bound,
    get connections() {
      return state.connections;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const mockServer = (handler: http.RequestListener): Promise<Mock> => mockServerOn('127.0.0.1', 0, handler);

interface AddressPair {
  port: number;
  vetted: Mock;
  rebound: Mock;
  close: () => Promise<void>;
}

async function addressPair(handler: http.RequestListener = (_req, res) => res.end('vetted')): Promise<AddressPair> {
  for (let attempt = 0; ; attempt++) {
    const vetted = await mockServerOn('127.0.0.2', 0, handler);
    try {
      const rebound = await mockServerOn('127.0.0.1', vetted.port, (_req, res) => res.end('rebound'));
      return {
        port: vetted.port,
        vetted,
        rebound,
        close: async () => {
          await vetted.close();
          await rebound.close();
        },
      };
    } catch (err) {
      await vetted.close();
      if (attempt >= 4) throw err;
    }
  }
}

function testPolicy(extra: Record<string, unknown> = {}) {
  return { allowedPrivateHosts: ['127.0.0.1'], ...extra };
}

test('a target that resolves to a private address is refused before any connection', async (t) => {
  const mock = await mockServer((_req, res) => res.end('should never be reached'));
  t.after(() => mock.close());

  const fetcher = new SafeFetcher();
  await assert.rejects(
    () => fetcher.fetch(`${mock.origin}/`),
    (err: unknown) => err instanceof BlockedTargetError && /private address/.test(err.reason),
  );
  assert.equal(mock.connections, 0, 'the guard opened a socket before refusing');
});

test('the cloud metadata address is refused by literal', async () => {
  const fetcher = new SafeFetcher();
  await assert.rejects(
    () => fetcher.fetch('http://169.254.169.254/latest/meta-data/'),
    (err: unknown) => err instanceof BlockedTargetError && /private address/.test(err.reason),
  );
});

test('non-http schemes and embedded credentials are refused', async () => {
  const fetcher = new SafeFetcher();
  await assert.rejects(
    () => fetcher.fetch('file:///etc/passwd'),
    (err: unknown) => err instanceof BlockedTargetError && /scheme/.test(err.reason),
  );
  await assert.rejects(
    () => fetcher.fetch('https://user:pass@example.com/'),
    (err: unknown) => err instanceof BlockedTargetError && /credentials/.test(err.reason),
  );
});

test('a redirect into a blocked address is refused, and the hop is never fetched', async (t) => {
  const mock = await mockServer((_req, res) => {
    res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
    res.end();
  });
  t.after(() => mock.close());

  const fetcher = new SafeFetcher(testPolicy());
  await assert.rejects(
    () => fetcher.fetch(`${mock.origin}/start`),
    (err: unknown) => err instanceof BlockedTargetError && /169\.254\.169\.254/.test(err.url),
  );
});

test('a redirect to another private host is refused even though the first hop was allowed', async (t) => {
  const mock = await mockServer((_req, res) => {
    res.writeHead(302, { location: 'http://10.0.0.5/internal' });
    res.end();
  });
  t.after(() => mock.close());

  const fetcher = new SafeFetcher(testPolicy());
  await assert.rejects(
    () => fetcher.fetch(`${mock.origin}/start`),
    (err: unknown) => err instanceof BlockedTargetError && /private address/.test(err.reason),
  );
});

test('same-origin redirects are followed and recorded', async (t) => {
  const mock = await mockServer((req, res) => {
    if (req.url === '/one') {
      res.writeHead(302, { location: '/two' });
      return res.end();
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('arrived');
  });
  t.after(() => mock.close());

  const res = await new SafeFetcher(testPolicy()).fetch(`${mock.origin}/one`);
  assert.equal(res.status, 200);
  assert.equal(res.body, 'arrived');
  assert.equal(res.redirects.length, 1);
  assert.match(res.url, /\/two$/);
  assert.equal(res.requestedUrl, `${mock.origin}/one`);
});

test('a redirect loop stops at the cap', async (t) => {
  const mock = await mockServer((_req, res) => {
    res.writeHead(302, { location: '/again' });
    res.end();
  });
  t.after(() => mock.close());

  const fetcher = new SafeFetcher(testPolicy({ maxRedirects: 3 }));
  await assert.rejects(
    () => fetcher.fetch(`${mock.origin}/`),
    (err: unknown) => err instanceof BlockedTargetError && /more than 3 redirects/.test(err.reason),
  );
  assert.equal(fetcher.requests, 4);
});

test('an oversized body is truncated rather than buffered whole', async (t) => {
  const mock = await mockServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    for (let i = 0; i < 10; i++) res.write('x'.repeat(100 * 1024));
    res.end();
  });
  t.after(() => mock.close());

  const res = await new SafeFetcher(testPolicy({ maxBytes: 1024 })).fetch(`${mock.origin}/`);
  assert.equal(res.bytes, 1024);
  assert.equal(res.body.length, 1024);
  assert.equal(res.truncated, true);
});

test('a non-2xx status is a result, not an error', async (t) => {
  const mock = await mockServer((_req, res) => {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('nope');
  });
  t.after(() => mock.close());

  const res = await new SafeFetcher(testPolicy()).fetch(`${mock.origin}/llms.txt`);
  assert.equal(res.status, 404);
  assert.equal(res.body, 'nope');
});

test('the total budget is shared across requests and refuses the next one', async (t) => {
  const mock = await mockServer((_req, res) => res.end('ok'));
  t.after(() => mock.close());

  const fetcher = new SafeFetcher(testPolicy({ totalBudgetMs: 1 }), Date.now() - 60_000);
  await assert.rejects(
    () => fetcher.fetch(`${mock.origin}/`),
    (err: unknown) => err instanceof BudgetExhaustedError,
  );
  assert.equal(mock.connections, 0);
});

test('a name resolving to both a public and a private address is refused whole', async (t) => {
  t.mock.method(dns, 'lookup', async () => [
    { address: '93.184.216.34', family: 4 },
    { address: '10.0.0.7', family: 4 },
  ]);
  await assert.rejects(
    () => new SafeFetcher().fetch('http://split-horizon.test/'),
    (err: unknown) =>
      err instanceof BlockedTargetError &&
      !/10\.0\.0\.7/.test(err.reason) &&
      /private address/.test(err.reason),
  );
});

test('an all-public DNS answer is allowed through the same path', async (t) => {
  t.mock.method(dns, 'lookup', async () => [
    { address: '93.184.216.34', family: 4 },
    { address: '2606:4700::1111', family: 6 },
  ]);
  await assert.doesNotReject(() => assertConnectableUrl('http://both-public.test/', DEFAULT_POLICY));
});

test('the connection goes to the address that was vetted, not to a swapped second answer', async (t) => {
  const pair = await addressPair();
  t.after(() => pair.close());

  t.mock.method(dns, 'lookup', async () => [{ address: '127.0.0.2', family: 4 }]);
  const swapped = t.mock.method(dnsCallback, 'lookup', ((
    _host: string,
    _opts: unknown,
    cb: (err: null, addresses: Array<{ address: string; family: number }>) => void,
  ) => {
    cb(null, [{ address: '127.0.0.1', family: 4 }]);
  }) as typeof dnsCallback.lookup);

  const fetcher = new SafeFetcher({ allowedPrivateHosts: ['rebind.test'] });
  const res = await fetcher.fetch(`http://rebind.test:${pair.port}/`);

  assert.equal(res.body, 'vetted', 'the request landed on the rebound address');
  assert.equal(pair.rebound.connections, 0, 'the swapped answer was connected to');
  assert.equal(swapped.mock.callCount(), 0, 'the connect consulted a resolver a second time');
});

test('a swapped answer cannot reach a private address on a redirect hop either', async (t) => {
  const pair = await addressPair((req, res) => {
    if (req.url === '/start') {
      res.writeHead(302, { location: '/moved' });
      return res.end();
    }
    res.end('vetted');
  });
  t.after(() => pair.close());

  t.mock.method(dns, 'lookup', async () => [{ address: '127.0.0.2', family: 4 }]);
  t.mock.method(dnsCallback, 'lookup', ((
    _host: string,
    _opts: unknown,
    cb: (err: null, addresses: Array<{ address: string; family: number }>) => void,
  ) => {
    cb(null, [{ address: '127.0.0.1', family: 4 }]);
  }) as typeof dnsCallback.lookup);

  const fetcher = new SafeFetcher({ allowedPrivateHosts: ['rebind.test'] });
  await fetcher.fetch(`http://rebind.test:${pair.port}/start`);
  assert.equal(pair.rebound.connections, 0, 'a redirect hop escaped the pin');
});

test('the per-request timer covers the body read, not just the headers', async (t) => {
  const mock = await mockServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.write('start');
    const timer = setInterval(() => res.write('.'), 50);
    res.on('close', () => clearInterval(timer));
  });
  t.after(() => mock.close());

  const started = Date.now();
  await assert.rejects(() =>
    new SafeFetcher(testPolicy({ perRequestTimeoutMs: 400 })).fetch(`${mock.origin}/`),
  );
  assert.ok(Date.now() - started < 5000, 'the body read outlived the per-request timeout');
});

test('the per-request timer is capped by whatever is left of the audit budget', async (t) => {
  const mock = await mockServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.write('start');
    const timer = setInterval(() => res.write('.'), 50);
    res.on('close', () => clearInterval(timer));
  });
  t.after(() => mock.close());

  const started = Date.now();
  const fetcher = new SafeFetcher(
    testPolicy({ perRequestTimeoutMs: 30_000, totalBudgetMs: 500 }),
    Date.now(),
  );
  await assert.rejects(() => fetcher.fetch(`${mock.origin}/`));
  assert.ok(Date.now() - started < 5000, 'the request outlived the remaining audit budget');
});

test('the auditor identifies itself', async (t) => {
  let seen = '';
  const mock = await mockServer((req, res) => {
    seen = String(req.headers['user-agent'] ?? '');
    res.end('ok');
  });
  t.after(() => mock.close());

  await new SafeFetcher(testPolicy()).fetch(`${mock.origin}/`);
  assert.match(seen, /^steward-audit\//);
  assert.match(seen, /https:\/\/www\.mattpyle\.com\/steward/);
  assert.equal(seen, AUDIT_USER_AGENT);
});

test('the robots.txt token is the User-Agent product token', () => {
  assert.equal(AUDIT_USER_AGENT.split('/')[0], AUDIT_AGENT_TOKEN);
});

test('one name describes the auditor everywhere it says so', () => {
  const report = assembleResult({
    input: 'example.com',
    origin: 'https://example.com',
    startedAt: '2026-09-06T09:15:00.000Z',
    finishedAt: '2026-09-06T09:15:03.200Z',
    requests: 14,
    checks: [],
    notes: [],
  });
  assert.equal(report.tool.name, AUDIT_AGENT_TOKEN);
  assert.equal(report.tool.name, AUDIT_USER_AGENT.split('/')[0]);
  assert.equal(TOOL_NAME, AUDIT_AGENT_TOKEN);
});

test('one version describes the auditor everywhere it says so', () => {
  assert.equal(AUDIT_USER_AGENT.split('/')[1].split(' ')[0], AUDIT_VERSION);
  assert.equal(TOOL_VERSION, AUDIT_VERSION);
});

test('the User-Agent survives being passed to Chrome as a flag', () => {
  assert.doesNotMatch(AUDIT_USER_AGENT, /[,;]/);
});
