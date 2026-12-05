import { test, before, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import dnsCallback from 'node:dns';
import http2 from 'node:http2';
import tls from 'node:tls';
import type { AddressInfo, Socket } from 'node:net';
import { BlockedTargetError, SafeFetcher } from '../../src/lib/agent-audit/safe-fetch.js';
import { selfSignedCert } from '../helpers/self-signed-cert.js';

/**
 * The pinned connection over HTTP/2. `agent-audit-safe-fetch.test.ts` holds the
 * same pin over plain HTTP, where HTTP/2 is never negotiated.
 *
 * The servers also accept HTTP/1.1, so a client that does not offer HTTP/2 gets
 * an answer and fails on the recorded protocol rather than on the handshake.
 */

const HOST = 'rebind.test';
const VETTED = '127.0.0.2';
const REBOUND = '127.0.0.1';

const { key, cert } = selfSignedCert(HOST);

// Trust is added to this test process only: each test file runs in its own.
const trusted = tls.getCACertificates('default');
before(() => tls.setDefaultCACertificates([...trusted, cert]));
after(() => tls.setDefaultCACertificates(trusted));

interface H2Mock {
  port: number;
  connections: number;
  requests: Array<{ httpVersion: string; path: string }>;
  close: () => Promise<void>;
}

/** Answers `/start` with a redirect to `/moved`, and every other path with `name`. */
async function h2Server(host: string, port: number, name: string): Promise<H2Mock> {
  const sockets = new Set<Socket>();
  const requests: H2Mock['requests'] = [];
  let connections = 0;
  const server = http2.createSecureServer({ key, cert, allowHTTP1: true }, (req, res) => {
    requests.push({ httpVersion: req.httpVersion, path: req.url });
    if (req.url === '/start') {
      res.writeHead(302, { location: '/moved' });
      res.end();
      return;
    }
    res.end(name);
  });
  server.on('connection', (socket: Socket) => {
    connections++;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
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
    requests,
    get connections() {
      return connections;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      }),
  };
}

/**
 * Two servers on one port and two loopback addresses, with one certificate, so
 * that only the pin decides which of them a request can reach. The second bind
 * can lose the port to another process, so it retries.
 */
async function h2Pair(t: TestContext): Promise<{ port: number; vetted: H2Mock; rebound: H2Mock }> {
  for (let attempt = 0; ; attempt++) {
    const vetted = await h2Server(VETTED, 0, 'vetted');
    try {
      const rebound = await h2Server(REBOUND, vetted.port, 'rebound');
      t.after(async () => {
        await vetted.close();
        await rebound.close();
      });
      return { port: vetted.port, vetted, rebound };
    } catch (err) {
      await vetted.close();
      if (attempt >= 4) throw err;
    }
  }
}

/**
 * The vetting lookup answers `VETTED`. The lookup an unpinned connect would make
 * answers `REBOUND`, a private address. Returns the second one's mock.
 */
function rebindDns(t: TestContext) {
  t.mock.method(dns, 'lookup', async () => [{ address: VETTED, family: 4 }]);
  return t.mock.method(dnsCallback, 'lookup', ((
    _host: string,
    _opts: unknown,
    cb: (err: null, addresses: Array<{ address: string; family: number }>) => void,
  ) => {
    cb(null, [{ address: REBOUND, family: 4 }]);
  }) as typeof dnsCallback.lookup);
}

const exemptFetcher = () => new SafeFetcher({ allowedPrivateHosts: [HOST] });

test('over HTTP/2 the connection goes to the vetted address, not to a swapped second answer', async (t) => {
  const pair = await h2Pair(t);
  const swapped = rebindDns(t);

  const res = await exemptFetcher().fetch(`https://${HOST}:${pair.port}/`);

  assert.equal(res.body, 'vetted', 'the request landed on the rebound address');
  assert.equal(pair.rebound.connections, 0, 'the swapped answer was connected to');
  assert.equal(swapped.mock.callCount(), 0, 'the connect consulted a resolver a second time');
  assert.deepEqual(pair.vetted.requests, [{ httpVersion: '2.0', path: '/' }]);
});

test('over HTTP/2 a redirect hop is pinned too', async (t) => {
  const pair = await h2Pair(t);
  const swapped = rebindDns(t);

  const res = await exemptFetcher().fetch(`https://${HOST}:${pair.port}/start`);

  assert.equal(res.body, 'vetted', 'a redirect hop landed on the rebound address');
  assert.equal(pair.rebound.connections, 0, 'a redirect hop escaped the pin');
  assert.equal(swapped.mock.callCount(), 0, 'a connect consulted a resolver a second time');
  assert.deepEqual(pair.vetted.requests, [
    { httpVersion: '2.0', path: '/start' },
    { httpVersion: '2.0', path: '/moved' },
  ]);
});

test('an HTTP/2 server on a private address is refused before any connection', async (t) => {
  const pair = await h2Pair(t);
  rebindDns(t);

  await assert.rejects(
    () => new SafeFetcher().fetch(`https://${HOST}:${pair.port}/`),
    (err: unknown) => err instanceof BlockedTargetError && /private address/.test(err.reason),
  );
  assert.equal(pair.vetted.connections, 0, 'the guard opened a socket before refusing');
  assert.equal(pair.rebound.connections, 0);
});
