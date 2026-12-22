import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { setBy } from '../helpers/own-timers.js';
import { PING_RETRY_MS, sendHealthPing } from '../../src/lib/health-ping.js';

interface Received {
  url: string;
  body: string;
  contentType: string | undefined;
}

async function withServer(
  respond: (n: number, res: http.ServerResponse) => void,
  run: (base: string, received: Received[]) => Promise<void>,
): Promise<void> {
  const received: Received[] = [];
  let n = 0;
  const server = http.createServer((req, res) => {
    n++;
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => {
      received.push({
        url: req.url ?? '',
        body: Buffer.concat(chunks).toString('utf8'),
        contentType: req.headers['content-type'],
      });
      respond(n, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    await run(`http://127.0.0.1:${port}/pingkey`, received);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const OK_SHAPE = { ok: true, summary: 'all good' };
const BAD_SHAPE = { ok: false, summary: 'one page could not be audited' };

test('a healthy signal posts the summary to the check slug', async () => {
  await withServer(
    (_n, res) => res.end('OK'),
    async (base, received) => {
      const outcome = await sendHealthPing('nightly-scorecard', OK_SHAPE, base);
      assert.deepEqual(outcome, { signal: 'nightly-scorecard', ok: true, sent: true });
      assert.equal(received[0].url, '/pingkey/steward-nightly-scorecard');
      assert.equal(received[0].body, 'all good');
      assert.match(received[0].contentType ?? '', /text\/plain/);
    },
  );
});

test('a failed signal posts to /fail under the same slug', async () => {
  await withServer(
    (_n, res) => res.end('OK'),
    async (base, received) => {
      await sendHealthPing('run-shape', BAD_SHAPE, base);
      assert.equal(received[0].url, '/pingkey/steward-run-shape/fail');
      assert.equal(received[0].body, 'one page could not be audited');
    },
  );
});

test('a 500 is retried, and a later attempt that succeeds counts as sent', async () => {
  await withServer(
    (n, res) => {
      if (n < 3) {
        res.statusCode = 500;
        res.end('nope');
        return;
      }
      res.end('OK');
    },
    async (base, received) => {
      const outcome = await sendHealthPing('run-shape', BAD_SHAPE, base, 5);
      assert.equal(outcome.sent, true);
      assert.equal(received.length, 3);
    },
  );
});

test('a 404 is not retried — a missing check is configuration, not an outage', async () => {
  await withServer(
    (_n, res) => {
      res.statusCode = 404;
      res.end('not found');
    },
    async (base, received) => {
      const outcome = await sendHealthPing('run-shape', BAD_SHAPE, base);
      assert.equal(outcome.sent, false);
      assert.equal(received.length, 1);
      assert.match(outcome.reason ?? '', /404/);
      assert.match(outcome.reason ?? '', /steward-run-shape/);
    },
  );
});

test('a ping with no interval of its own waits two seconds before each retry', async (t) => {
  const waits: (number | undefined)[] = [];
  t.mock.method(globalThis, 'fetch', async () => new Response('nope', { status: 500 }));
  const real = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', ((done: () => void, ms?: number) => {
    if (!setBy('src/lib/health-ping.ts')) return real(done, ms);
    waits.push(ms);
    return real(done, 0);
  }) as typeof setTimeout);
  const notThePings = new Promise<void>((resolve) => setTimeout(resolve, 30));
  const outcome = await sendHealthPing('run-shape', BAD_SHAPE, 'http://127.0.0.1:1/key');
  assert.equal(outcome.sent, false);
  assert.equal(PING_RETRY_MS, 2_000);
  await notThePings;
  assert.deepEqual(waits, [PING_RETRY_MS, PING_RETRY_MS]);
});

test('a dead service is reported, never thrown', async () => {
  const outcome = await sendHealthPing('run-shape', BAD_SHAPE, 'http://127.0.0.1:1/key', 5);
  assert.equal(outcome.sent, false);
  assert.ok(outcome.reason);
});

test('an unset base is a silent no-op rather than an error', async () => {
  const outcome = await sendHealthPing('nightly-scorecard', OK_SHAPE, '');
  assert.deepEqual(outcome, {
    signal: 'nightly-scorecard',
    ok: true,
    sent: false,
    reason: 'STEWARD_HEALTHCHECK_BASE is unset',
  });
});

test('a base that is not a URL is refused without a request', async () => {
  const outcome = await sendHealthPing('run-shape', BAD_SHAPE, 'not a url');
  assert.equal(outcome.sent, false);
  assert.ok(outcome.reason);
});

test('a non-http scheme is refused', async () => {
  const outcome = await sendHealthPing('run-shape', BAD_SHAPE, 'file:///tmp/x');
  assert.equal(outcome.sent, false);
  assert.match(outcome.reason ?? '', /http\(s\)/);
});

test('the action-usage signal resolves to its own check slug', async () => {
  await withServer(
    (_n, res) => res.end('OK'),
    async (base, received) => {
      const ok = await sendHealthPing('action-usage', OK_SHAPE, base);
      assert.equal(ok.sent, true);
      assert.equal(received[0].url, '/pingkey/steward-action-usage');

      const bad = await sendHealthPing('action-usage', BAD_SHAPE, base);
      assert.equal(bad.sent, true);
      assert.equal(received[1].url, '/pingkey/steward-action-usage/fail');
      assert.equal(received[1].body, BAD_SHAPE.summary);
    },
  );
});
