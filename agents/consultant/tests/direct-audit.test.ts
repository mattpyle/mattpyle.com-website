import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { ActivityExecutionFailedError, ServiceError, TimeoutFailure } from '@temporalio/client';
import { ApplicationFailure } from '@temporalio/common';
import { Worker } from '@temporalio/worker';
import { directAuditOn } from '../src/direct-audit.js';
import { startHarness, type Harness } from './helpers/env.js';

const SITE = new URL('../../../src/lib/mcp-fast-standalone.mjs', import.meta.url);
const NOW = new Date('2026-12-31T17:42:11.000Z');
const ORIGIN = 'https://example.com';
const BLOCKED = 'https://blocked.example';
const SLOW = 'https://slow.example';
const idle = new AbortController().signal;

type Start = (type: string, options: any) => Promise<{ result(): Promise<unknown> }>;

function fakeClient(start: Start): any {
  return {
    withDeadline: (_at: Date, call: () => Promise<unknown>) => call(),
    withAbortSignal: (_signal: AbortSignal, call: () => Promise<unknown>) => call(),
    activity: { start, getHandle: () => assert.fail('no handle is needed') },
  };
}

test('the consultant starts an audit exactly as the site does, so the two share one audit an hour', async () => {
  const starts: unknown[] = [];
  const client = fakeClient(async (type, options) => {
    starts.push({ type, options });
    return { result: async () => ({ tool: {} }) };
  });
  const { createFastAuditRunner } = await import(SITE.href);
  const site = createFastAuditRunner({
    getClient: async () => client,
    runInFunction: () => assert.fail('the site had a worker'),
    budgetMs: 45_000,
    now: () => NOW,
  });
  await site(ORIGIN, { origin: ORIGIN });
  await directAuditOn(client, () => NOW)(ORIGIN, idle);
  assert.equal(starts.length, 2);
  assert.deepEqual(starts[1], starts[0]);
});

test('only an audit that no worker took may be run again elsewhere', async () => {
  const closed = (cause: Error) => new ActivityExecutionFailedError('Activity execution failed', cause, 'id', 'run');
  const ending = (err: Error) => directAuditOn(fakeClient(async () => ({ result: () => Promise.reject(err) })))(ORIGIN, idle);
  const timeout = (type: 'SCHEDULE_TO_START' | 'START_TO_CLOSE') => closed(new TimeoutFailure('late', undefined, type));
  assert.equal((await ending(timeout('SCHEDULE_TO_START'))).outcome, 'never-started');
  assert.equal((await ending(timeout('START_TO_CLOSE'))).outcome, 'failed');
  await assert.rejects(ending(new Error('the connection dropped')), /connection dropped/);
});

test('a refused start may be run elsewhere, and a start whose answer was lost is retried', async () => {
  const starting = (code: number) => {
    const cause = Object.assign(new Error('grpc'), { code, details: 'grpc', metadata: {} });
    return directAuditOn(fakeClient(() => Promise.reject(new ServiceError('start failed', { cause }))))(ORIGIN, idle);
  };
  const PERMISSION_DENIED = 7;
  const DEADLINE_EXCEEDED = 4;
  assert.equal((await starting(PERMISSION_DENIED)).outcome, 'never-started');
  await assert.rejects(starting(DEADLINE_EXCEEDED), /start failed/);
});

let h: Harness;
let runs: string[] = [];
let finish = () => {};
let began = () => {};
let finished: Promise<void>;
const holdSlowAudit = () => {
  finished = new Promise((resolve) => {
    finish = resolve;
  });
  return new Promise<void>((resolve) => {
    began = resolve;
  });
};
let stop: () => Promise<void>;

before(async () => {
  h = await startHarness();
  const worker = await Worker.create({
    connection: h.env.nativeConnection,
    namespace: h.env.namespace ?? 'default',
    taskQueue: 'steward-audit-fast',
    activities: {
      async auditSiteFast(url: string) {
        runs.push(url);
        if (url === BLOCKED) throw ApplicationFailure.nonRetryable('not a public address', 'BlockedTarget');
        if (url === SLOW) {
          began();
          await finished;
        }
        return { audited: url };
      },
    },
  });
  const running = worker.run();
  stop = async () => {
    worker.shutdown();
    await running;
  };
});
after(async () => {
  finish();
  await stop?.();
  await h?.stop();
});

test('a second audit of a site in the same hour returns the first one, finished or not', async () => {
  runs = [];
  const audit = directAuditOn(h.env.client, () => new Date());
  const first = await audit(ORIGIN, idle);
  assert.deepEqual(first, { outcome: 'audited', data: { audited: ORIGIN } });
  assert.deepEqual(await audit(ORIGIN, idle), first);
  assert.deepEqual(runs, [ORIGIN]);
  assert.equal((await audit(BLOCKED, idle)).outcome, 'failed');
});

test('a caller who stops waiting leaves the audit running for whoever shares it', async () => {
  const running = holdSlowAudit();
  const audit = directAuditOn(h.env.client, () => new Date());
  const leaving = new AbortController();
  const left = audit(SLOW, leaving.signal);
  const stayed = audit(SLOW, idle);
  const gone = assert.rejects(left);
  await running;
  leaving.abort();
  await gone;
  finish();
  assert.deepEqual(await stayed, { outcome: 'audited', data: { audited: SLOW } });
});
