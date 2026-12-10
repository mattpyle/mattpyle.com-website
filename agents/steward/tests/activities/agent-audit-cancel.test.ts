import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import dns from 'node:dns/promises';
import type { AddressInfo } from 'node:net';
import { CancelledFailure } from '@temporalio/common';
import { MockActivityEnvironment } from '@temporalio/testing';
import { auditSiteFast, auditSiteFetchChecks } from '../../src/activities/agent-audit.js';
import { runFastAudit, runFetchChecks } from '../../src/lib/agent-audit/checks.js';
import { HEARTBEAT_MS as PUMP_MS } from '../../src/activities/heartbeat.js';
import { HEARTBEAT_MS } from '../../src/lib/agent-audit/deep-contract.js';

interface Target {
  origin: string;
  requests: string[];
  requestsAfter: (at: number) => string[];
  firstRequest: Promise<void>;
}

async function stallingTarget(t: TestContext, respond: (res: http.ServerResponse) => void): Promise<Target> {
  const log: Array<{ path: string; at: number }> = [];
  let arrived!: () => void;
  const firstRequest = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  const sockets = new Set<import('node:net').Socket>();
  const server = http.createServer((req, res) => {
    log.push({ path: req.url ?? '', at: Date.now() });
    arrived();
    respond(res);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(
    () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  );
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    get requests() {
      return log.map((r) => r.path);
    },
    requestsAfter: (at) => log.filter((r) => r.at > at).map((r) => r.path),
    firstRequest,
  };
}

const neverAnswers = () => {};

const halfBody = (res: http.ServerResponse) => {
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.write('User-agent: *\n');
};

const POLICY = { allowedPrivateHosts: ['127.0.0.1'], perRequestTimeoutMs: 20_000, totalBudgetMs: 30_000 };

const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

const PROMPT_MS = 2_000;

function promptly<T>(running: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the audit did not stop within ${PROMPT_MS} ms of the abort`)), PROMPT_MS);
  });
  return Promise.race([running, late]).finally(() => clearTimeout(timer));
}

const engines: Array<{ name: string; run: (origin: string, signal: AbortSignal) => Promise<unknown> }> = [
  { name: 'runFastAudit', run: (origin: string, signal: AbortSignal) => runFastAudit(origin, { policy: POLICY, signal }) },
  {
    name: 'runFetchChecks',
    run: (origin: string, signal: AbortSignal) => runFetchChecks(origin, { policy: POLICY, signal, maxPages: 3 }),
  },
];

const stalls = [
  { name: 'while it waits for the response headers', respond: neverAnswers },
  { name: 'while it reads the body', respond: halfBody },
];

for (const engine of engines) {
  for (const stall of stalls) {
    test(`${engine.name}: an abort ${stall.name} throws the abort's reason and sends no further request`, async (t) => {
      const target = await stallingTarget(t, stall.respond);
      const controller = new AbortController();
      const running = engine.run(target.origin, controller.signal);
      await target.firstRequest;
      const reason = new CancelledFailure('CANCELLED');
      const abortedAt = Date.now();
      controller.abort(reason);

      await assert.rejects(promptly(running), (err) => err === reason);
      await settle();
      assert.deepEqual(target.requests, ['/robots.txt']);
      assert.deepEqual(target.requestsAfter(abortedAt), []);
    });
  }
}

function holdDns(t: TestContext, address = '127.0.0.1'): { calls: () => number; called: Promise<void>; release: () => void } {
  let count = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let signalCalled!: () => void;
  const called = new Promise<void>((resolve) => {
    signalCalled = resolve;
  });
  t.after(() => release());
  t.mock.method(dns, 'lookup', async () => {
    count++;
    signalCalled();
    await held;
    return [{ address, family: 4 }];
  });
  return { calls: () => count, called, release };
}

for (const engine of engines) {
  test(`${engine.name}: an abort during the address lookup sends no request to a target that would answer`, async (t) => {
    const target = await stallingTarget(t, (res) => res.end('ok'));
    const lookup = holdDns(t);
    const controller = new AbortController();
    const running = engine.run(target.origin, controller.signal);
    await lookup.called;
    const reason = new CancelledFailure('CANCELLED');
    controller.abort(reason);
    lookup.release();

    await assert.rejects(promptly(running), (err) => err === reason);
    await settle();
    assert.deepEqual(target.requests, []);
    assert.equal(lookup.calls(), 1);
  });
}

for (const engine of engines) {
  test(`${engine.name}: an abort during an address lookup that never returns ends the audit at once`, async (t) => {
    const target = await stallingTarget(t, (res) => res.end('ok'));
    const lookup = holdDns(t);
    const controller = new AbortController();
    const running = engine.run(target.origin, controller.signal);
    await lookup.called;
    const reason = new CancelledFailure('CANCELLED');
    controller.abort(reason);

    await assert.rejects(promptly(running), (err) => err === reason);
    assert.deepEqual(target.requests, []);
  });
}

const activities: Array<{ name: string; run: (env: MockActivityEnvironment) => Promise<unknown> }> = [
  { name: 'auditSiteFast', run: (env: MockActivityEnvironment) => env.run(auditSiteFast, 'https://audit-target.example', { budgetMs: 30_000 }) },
  {
    name: 'auditSiteFetchChecks',
    run: (env: MockActivityEnvironment) =>
      env.run(auditSiteFetchChecks, 'https://audit-target.example', { budgetMs: 30_000, maxPages: 3 }),
  },
];

for (const activity of activities) {
  for (const reason of ['CANCELLED', 'TIMED_OUT'] as const) {
    test(`${activity.name}: a ${reason} cancel during the address lookup ends the activity as cancelled, with no request sent`, async (t) => {
      const lookup = holdDns(t);
      const env = new MockActivityEnvironment();
      const running = activity.run(env);
      await lookup.called;
      env.cancel(reason);
      lookup.release();

      await assert.rejects(promptly(running), (err) => err instanceof CancelledFailure && err.message === reason);
      assert.equal(env.context.cancellationSignal.reason, await running.catch((err: unknown) => err));
      await settle();
      assert.equal(lookup.calls(), 1);
    });
  }

  test(`${activity.name}: an activity cancelled before it starts sends nothing and returns no report`, async (t) => {
    const lookup = holdDns(t);
    const env = new MockActivityEnvironment();
    env.cancel('CANCELLED');

    await assert.rejects(activity.run(env), (err) => err instanceof CancelledFailure);
    assert.equal(lookup.calls(), 0);
  });
}

test('the heartbeat pump beats at the interval the fast audit contract states', () => {
  assert.equal(PUMP_MS, HEARTBEAT_MS);
  assert.equal(PUMP_MS, 5_000);
});
