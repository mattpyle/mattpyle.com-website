import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import dns from 'node:dns/promises';
import dnsCallback from 'node:dns';
import net, { type AddressInfo } from 'node:net';
import { DEFAULT_POLICY, type FetchPolicy } from '../../src/lib/agent-audit/safe-fetch.js';
import { startVettingProxy, type VettingProxy } from '../../src/lib/agent-audit/vetting-proxy.js';

interface Mock {
  origin: string;
  port: number;
  requests: string[];
  connections: number;
  close: () => Promise<void>;
}

async function mockServer(handler: http.RequestListener): Promise<Mock> {
  const requests: string[] = [];
  const state = { connections: 0 };
  const server = http.createServer((req, res) => {
    requests.push(req.url ?? '');
    handler(req, res);
  });
  server.on('connection', () => {
    state.connections++;
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    port,
    requests,
    get connections() {
      return state.connections;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

interface ProxiedResponse {
  status: number;
  body: string;
  headers: http.IncomingHttpHeaders;
}

function throughProxy(proxy: VettingProxy, url: string): Promise<ProxiedResponse> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxy.port,
        method: 'GET',
        path: url,
        headers: { host: target.host, 'proxy-connection': 'keep-alive' },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function tunnelThroughProxy(proxy: VettingProxy, authority: string): Promise<{ established: boolean; status: number }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: proxy.port,
      method: 'CONNECT',
      path: authority,
      agent: false,
    });
    req.on('connect', (res, socket) => {
      socket.destroy();
      resolve({ established: res.statusCode === 200, status: res.statusCode ?? 0 });
    });
    req.on('response', (res) => {
      res.resume();
      resolve({ established: false, status: res.statusCode ?? 0 });
    });
    req.on('error', reject);
    req.end();
  });
}

function policy(over: Partial<FetchPolicy> = {}): FetchPolicy {
  return { ...DEFAULT_POLICY, ...over };
}

test('a subresource pointed at a blocked address is refused, and nothing connects to it', async (t) => {
  const proxy = await startVettingProxy(policy());
  t.after(() => proxy.close());

  const res = await throughProxy(proxy, 'http://169.254.169.254/latest/meta-data/');
  assert.equal(res.status, 403);
  assert.match(res.body, /private address/);
  assert.deepEqual(
    proxy.blocked.map((b) => b.url),
    ['http://169.254.169.254/latest/meta-data/'],
  );
});

test('an allowed subresource reaches the site unchanged', async (t) => {
  const site = await mockServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/css' });
    res.end('body{}');
  });
  t.after(() => site.close());
  const proxy = await startVettingProxy(policy({ allowedPrivateHosts: ['127.0.0.1'] }));
  t.after(() => proxy.close());

  const res = await throughProxy(proxy, `${site.origin}/style.css`);
  assert.equal(res.status, 200);
  assert.equal(res.body, 'body{}');
  assert.equal(res.headers['content-type'], 'text/css');
  assert.deepEqual(site.requests, ['/style.css']);
  assert.deepEqual(proxy.blocked, []);
});

test('a top-level redirect is handed back rather than followed, and its target is vetted on its own', async (t) => {
  const site = await mockServer((_req, res) => {
    res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
    res.end();
  });
  t.after(() => site.close());
  const proxy = await startVettingProxy(policy({ allowedPrivateHosts: ['127.0.0.1'] }));
  t.after(() => proxy.close());

  const first = await throughProxy(proxy, `${site.origin}/sampled-page`);
  assert.equal(first.status, 302, 'the proxy followed the redirect itself');
  assert.equal(first.headers.location, 'http://169.254.169.254/latest/meta-data/');
  assert.deepEqual(proxy.blocked, [], 'nothing was refused before the browser asked for the target');

  const followed = await throughProxy(proxy, String(first.headers.location));
  assert.equal(followed.status, 403);
  assert.match(followed.body, /private address/);
  assert.equal(proxy.blocked.length, 1);
});

test('a CONNECT to a blocked host never opens a tunnel', async (t) => {
  const proxy = await startVettingProxy(policy());
  t.after(() => proxy.close());

  const res = await tunnelThroughProxy(proxy, '169.254.169.254:443');
  assert.equal(res.established, false, 'a tunnel to a link-local address was established');
  assert.equal(res.status, 403);
  assert.deepEqual(
    proxy.blocked.map((b) => b.url),
    ['https://169.254.169.254/'],
  );
});

test('a name that resolves to a private address is refused whichever way it arrives', async (t) => {
  t.mock.method(dns, 'lookup', async () => [{ address: '10.1.2.3', family: 4 }]);
  const proxy = await startVettingProxy(policy());
  t.after(() => proxy.close());

  const plain = await throughProxy(proxy, 'http://internal.example/admin');
  assert.equal(plain.status, 403);
  assert.match(plain.body, /private address/);

  const tunnel = await tunnelThroughProxy(proxy, 'internal.example:443');
  assert.equal(tunnel.established, false);
  assert.equal(tunnel.status, 403);
});

test('the proxy connects to the address it vetted, not to a swapped second answer', async (t) => {
  const vetted = await listenOn('127.0.0.2', 0, 'vetted');
  const rebound = await listenOn('127.0.0.1', vetted.port, 'rebound');
  t.after(async () => {
    await vetted.close();
    await rebound.close();
  });

  t.mock.method(dns, 'lookup', async () => [{ address: '127.0.0.2', family: 4 }]);
  t.mock.method(dnsCallback, 'lookup', ((
    _host: string,
    _opts: unknown,
    cb: (err: null, addresses: Array<{ address: string; family: number }>) => void,
  ) => {
    cb(null, [{ address: '127.0.0.1', family: 4 }]);
  }) as typeof dnsCallback.lookup);

  const proxy = await startVettingProxy(policy({ allowedPrivateHosts: ['rebind.test'] }));
  t.after(() => proxy.close());

  const res = await throughProxy(proxy, `http://rebind.test:${vetted.port}/asset.js`);
  assert.equal(res.body, 'vetted');
  assert.equal(rebound.connections, 0, 'the proxy connected to the swapped answer');
});

interface Bound {
  port: number;
  connections: number;
  close: () => Promise<void>;
}

async function listenOn(host: string, port: number, body: string): Promise<Bound> {
  const state = { connections: 0 };
  const server = http.createServer((_req, res) => res.end(body));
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
  return {
    port: (server.address() as AddressInfo).port,
    get connections() {
      return state.connections;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('close resolves promptly with a CONNECT tunnel still open', { timeout: 15_000 }, async (t) => {
  const site = http.createServer((_req, res) => res.end('ok'));
  await new Promise<void>((r) => site.listen(0, '127.0.0.1', () => r()));
  t.after(() => {
    site.closeAllConnections();
    site.close();
  });
  const sitePort = (site.address() as AddressInfo).port;

  const proxy = await startVettingProxy(policy({ allowedPrivateHosts: ['127.0.0.1'] }));

  const request =
    `CONNECT 127.0.0.1:${sitePort} HTTP/1.1\r\n` +
    `Host: 127.0.0.1:${sitePort}\r\n` +
    '\r\n';

  const tunnel = await new Promise<net.Socket>((resolve, reject) => {
    const socket = net.connect(proxy.port, '127.0.0.1', () => socket.write(request));
    socket.once('data', (chunk) => {
      assert.match(chunk.toString(), /^HTTP\/1\.1 200 /, 'the CONNECT tunnel did not open');
      resolve(socket);
    });
    socket.once('error', reject);
  });
  t.after(() => tunnel.destroy());

  const started = Date.now();
  await proxy.close();
  const elapsed = Date.now() - started;

  assert.ok(
    elapsed < 5_000,
    `close() took ${elapsed}ms with a tunnel open — it must not wait on sockets the server cannot reach`,
  );
});
