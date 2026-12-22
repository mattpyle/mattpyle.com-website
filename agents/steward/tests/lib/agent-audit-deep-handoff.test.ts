import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LIGHTHOUSE_LOAD_WAIT_MS, defaultRunners, lighthouseLoadWait, type AuditEngine } from '../../src/lib/agent-audit/deep.js';
import { AUDIT_USER_AGENT } from '../../src/lib/agent-audit/safe-fetch.js';
import type { VettingProxy } from '../../src/lib/agent-audit/vetting-proxy.js';

const PROXY = {
  port: 1,
  chromeFlags: ['--proxy-server=127.0.0.1:1', '--proxy-bypass-list=<-loopback>'],
  chromeOptions: ['proxy-server=127.0.0.1:1', 'proxy-bypass-list=<-loopback>'],
  blocked: [],
  close: async () => {},
} satisfies VettingProxy;

interface Calls {
  lighthouse: { url: string; opts: { flags?: Record<string, unknown>; chromeFlags?: string[] } }[];
  axe: { url: string; opts: { userAgent?: string; chromeOptions?: string[] } }[];
}

function fakeEngine(): { engine: AuditEngine; calls: Calls } {
  const calls: Calls = { lighthouse: [], axe: [] };
  const engine = {
    async runLighthouse(url, _signal, opts = {}) {
      calls.lighthouse.push({ url, opts });
      return { categories: {}, audits: {} } as never;
    },
    async runAxe(url, _signal, opts = {}) {
      calls.axe.push({ url, opts });
      return { violations: [], raw: [] };
    },
  } satisfies AuditEngine;
  return { engine, calls };
}

test('the Lighthouse runner hands the proxy flags to the launcher beside the identity flag', async () => {
  const { engine, calls } = fakeEngine();
  await defaultRunners(async () => engine).lighthouse('https://example.com/', 5_000, PROXY);

  assert.equal(calls.lighthouse.length, 1);
  assert.deepEqual(calls.lighthouse[0].opts.chromeFlags, [`--user-agent=${AUDIT_USER_AGENT}`, ...PROXY.chromeFlags]);
});

test('the axe runner hands the proxy options to the launcher with the identity', async () => {
  const { engine, calls } = fakeEngine();
  await defaultRunners(async () => engine).axe('https://example.com/', 5_000, PROXY);

  assert.equal(calls.axe.length, 1);
  assert.deepEqual(calls.axe[0].opts.chromeOptions, PROXY.chromeOptions);
  assert.equal(calls.axe[0].opts.userAgent, AUDIT_USER_AGENT);
});

test('the Lighthouse runner caps the load wait below the time left', async () => {
  const cases: Array<[number, number]> = [
    [90_000, 45_000],
    [75_000, 45_000],
    [70_000, 40_000],
    [60_000, 30_000],
    [40_000, 20_000],
    [20_000, 10_000],
  ];
  for (const [left, wait] of cases) {
    const { engine, calls } = fakeEngine();
    await defaultRunners(async () => engine).lighthouse('https://example.com/', left, PROXY);
    assert.equal(calls.lighthouse.at(-1)?.opts.flags?.maxWaitForLoad, wait, `left ${left}`);
    assert.equal(lighthouseLoadWait(left), wait);
  }
});

test('the load wait is capped at 45 seconds unless a caller passes its own cap', async () => {
  assert.equal(LIGHTHOUSE_LOAD_WAIT_MS, 45_000);
  assert.equal(lighthouseLoadWait(600_000), 45_000);
  const { engine, calls } = fakeEngine();
  await defaultRunners(async () => engine).lighthouse('https://example.com/', 600_000, PROXY);
  await defaultRunners(async () => engine, 5_000).lighthouse('https://example.com/', 40_000, PROXY);
  await defaultRunners(async () => engine, 5_000).lighthouse('https://example.com/', 6_000, PROXY);
  assert.deepEqual(calls.lighthouse.map(({ opts }) => opts.flags?.maxWaitForLoad), [45_000, 5_000, 3_000]);
});

test('the load wait is never above the time left', () => {
  for (const left of [1, 500, 5_000, 15_000, 90_000]) assert.ok(lighthouseLoadWait(left) <= left, `left ${left}`);
});
