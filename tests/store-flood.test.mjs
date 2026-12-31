import assert from 'node:assert/strict';
import test from 'node:test';
import { DAYS_KEY, dayKeyFor, recordA2aRequest, recordHit, recordMcpRequest } from '../src/lib/agent-hits.mjs';
import { readAgentTraffic } from '../src/lib/agent-traffic.mjs';
import { readPointer } from '../src/lib/audit-pointer.mjs';
import {
  DEFAULT_GLOBAL_PER_DAY,
  DEFAULT_PER_CALLER,
  DEFAULT_READ_PER_CALLER,
  MAX_COUNTERS_IN_MEMORY,
  checkRateLimit,
  refundReusedStart,
} from '../src/lib/mcp-rate-limit.mjs';
import { DAILY_COMMAND_CAPS } from '../src/lib/store-budget.mjs';

const ENV = { UPSTASH_REDIS_REST_URL: 'https://store.example', UPSTASH_REDIS_REST_TOKEN: 't', MCP_AUDIT_RATE_SECRET: 's' };
const NOON = new Date('2027-01-05T12:00:00.000Z');
const NEXT_DAY = new Date('2027-01-06T00:00:01.000Z');
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/161.0.0.0 Safari/537.36';
const COMMANDS_ONE_SERVER_MAY_OVERSHOOT = 14;

function sharedStore() {
  /** @type {Map<string, number>} */
  const counters = new Map();
  /** @type {Map<string, Map<string, number>>} */
  const hashes = new Map();
  /** @type {Map<string, Set<string>>} */
  const sets = new Map();
  const store = { commandsSent: 0, counters, hashes, sets, startServer };

  const add = (/** @type {string} */ key, /** @type {number} */ by) => {
    counters.set(key, (counters.get(key) ?? 0) + by);
    return counters.get(key);
  };
  /** @type {Record<string, (key: string, ...args: string[]) => unknown>} */
  const answers = {
    INCR: (key) => add(key, 1),
    INCRBY: (key, by) => add(key, Number(by)),
    DECR: (key) => add(key, -1),
    EXPIRE: () => 1,
    GET: () => JSON.stringify({ v: 1, report: { saved: true } }),
    SET: () => 'OK',
    HSET: () => 1,
    HINCRBY: (key, field, by) => {
      const hash = hashes.get(key) ?? new Map();
      hashes.set(key, hash.set(field, (hash.get(field) ?? 0) + Number(by)));
      return hash.get(field);
    },
    HGETALL: (key) => [...(hashes.get(key) ?? new Map())].flat().map(String),
    HKEYS: (key) => [...(hashes.get(key)?.keys() ?? [])],
    SADD: (key, member) => sets.set(key, (sets.get(key) ?? new Set()).add(member)).size,
    SMEMBERS: (key) => [...(sets.get(key) ?? [])],
    SUNION: (...keys) => keys.flatMap((key) => [...(sets.get(key) ?? [])]),
  };

  /** @returns {typeof fetch} */
  function startServer() {
    return async (_url, init) => {
      const commands = JSON.parse(String(init?.body));
      store.commandsSent += commands.length;
      return Response.json(commands.map((/** @type {string[]} */ [name, key, ...args]) => ({ result: answers[name](key, ...args) })));
    };
  }
  return store;
}

/**
 * @param {ReturnType<typeof sharedStore>} store
 * @param {number} count
 */
const startServers = (store, count) => Array.from({ length: count }, () => store.startServer());

const visit = (/** @type {typeof fetch} */ fetchImpl, now = NOON, extra = {}) =>
  recordHit({ event: 'surface', path: '/robots.txt', ua: CHROME, now, env: ENV, fetchImpl, ...extra });

const checkFrom = (/** @type {typeof fetch} */ fetchImpl, /** @type {string} */ ip, /** @type {'fast' | 'deep' | 'session' | 'read'} */ tier = 'fast', now = NOON) =>
  checkRateLimit({ ip, tier, now, env: ENV, fetchImpl });

/** @param {ReturnType<typeof sharedStore>} store */
async function spendTheVisitsCap(store) {
  const flooded = store.startServer();
  while ((await visit(flooded)).ok);
  return flooded;
}

const FLOODS = {
  'plain visits': () => ({}),
  'visits with a made-up signature': (/** @type {number} */ i) => ({
    identity: { unverified: { form: 'url', host: `host-${i}.example` } },
  }),
  'visits that name a new program each time': (/** @type {number} */ i) => ({
    ua: `prog${String.fromCharCode(97 + (i % 26), 97 + (Math.floor(i / 26) % 26))}/1.0`,
  }),
};

for (const [name, visitorFor] of Object.entries(FLOODS)) {
  test(`a flood of ${name} stops at the daily cap, whichever server answers`, async (t) => {
    t.mock.method(console, 'warn', () => {});
    const store = sharedStore();
    const servers = startServers(store, 20);
    for (let i = 0; i < 15_000; i += 1) await visit(servers[i % servers.length], NOON, visitorFor(i));

    assert.ok(store.commandsSent >= DAILY_COMMAND_CAPS.visits, `only ${store.commandsSent} commands were allowed`);
    assert.ok(
      store.commandsSent <= DAILY_COMMAND_CAPS.visits + servers.length * COMMANDS_ONE_SERVER_MAY_OVERSHOOT,
      `${store.commandsSent} commands were sent`
    );
  });
}

test('the budget is charged for every command it covers, including its own', async () => {
  const store = sharedStore();
  const server = store.startServer();
  await visit(server, NOON, { ua: 'curl/8.7.1' });
  await visit(server, NOON, { identity: { unverified: { form: 'url', host: 'host.example' } } });
  await recordMcpRequest({ body: { jsonrpc: '2.0', id: 1, method: 'tools/list' }, now: NOON, env: ENV, fetchImpl: server });
  await recordA2aRequest({ facts: { method: 'GetTask', skill: 'none', tier: 'none' }, now: NOON, env: ENV, fetchImpl: server });
  assert.deepEqual([...store.counters.values()], [store.commandsSent]);
});

test('a visit after the first costs a server two commands, and the day is still listed', async () => {
  const store = sharedStore();
  const server = store.startServer();
  await visit(server);
  const afterFirst = store.commandsSent;
  await visit(server);
  assert.equal(store.commandsSent - afterFirst, 2);
  assert.deepEqual([...(store.sets.get(DAYS_KEY) ?? [])], ['2027-01-05']);
  assert.deepEqual([...(store.hashes.get(dayKeyFor('2027-01-05'))?.values() ?? [])], [2]);

  await visit(server, NEXT_DAY);
  assert.deepEqual([...(store.sets.get(DAYS_KEY) ?? [])], ['2027-01-05', '2027-01-06']);
});

test('counting starts again at midnight UTC', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const flooded = await spendTheVisitsCap(sharedStore());
  assert.deepEqual(await visit(flooded), { ok: false, reason: 'daily-cap' });
  assert.equal((await visit(flooded, NEXT_DAY)).ok, true);
});

test('a server says once in its log that the cap was reached', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const flooded = await spendTheVisitsCap(sharedStore());
  await visit(flooded);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0].arguments[0]), /name="visits" outcome="daily-cap"/);
});

test('the audit limits still allow and refuse correctly once the visits cap is spent', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const flooded = await spendTheVisitsCap(sharedStore());
  const verdicts = [];
  for (let i = 0; i <= DEFAULT_PER_CALLER; i += 1) verdicts.push((await checkFrom(flooded, '203.0.113.9')).allowed);
  assert.deepEqual(verdicts, [...Array(DEFAULT_PER_CALLER).fill(true), false]);
  assert.equal((await checkFrom(flooded, '203.0.113.9', 'deep')).allowed, true);
  assert.equal((await checkFrom(flooded, '203.0.113.9', 'session')).allowed, true);
});

test('reads stay limited for each caller after the cap, and cost no commands', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const store = sharedStore();
  const flooded = await spendTheVisitsCap(store);
  const before = store.commandsSent;
  const verdicts = [];
  for (let i = 0; i <= DEFAULT_READ_PER_CALLER; i += 1) verdicts.push((await checkFrom(flooded, '203.0.113.9', 'read')).allowed);
  assert.deepEqual(verdicts, [...Array(DEFAULT_READ_PER_CALLER).fill(true), false]);
  assert.equal(store.commandsSent, before);
});

test('the activity page keeps its counts after the cap and stops reading the store', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const store = sharedStore();
  const flooded = await spendTheVisitsCap(store);
  const first = await readAgentTraffic({ env: ENV, now: NOON, fetchImpl: flooded });
  const before = store.commandsSent;
  const second = await readAgentTraffic({ env: ENV, now: NOON, fetchImpl: flooded });
  assert.equal(first.ok, true);
  assert.ok(first.dayHashes[0].fields, 'the day has its counts');
  assert.deepEqual(second, first);
  assert.equal(store.commandsSent, before);
});

test('a flood of saved audit pages stops at its own cap and leaves visits counted', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const store = sharedStore();
  const server = store.startServer();
  const read = () => readPointer({ origin: 'https://site.example', env: ENV, fetchImpl: server });
  assert.deepEqual(await read(), { report: { saved: true } });
  for (let i = 0; i < 2_000; i += 1) await read();
  assert.ok(store.commandsSent <= DAILY_COMMAND_CAPS['saved-audits'] + COMMANDS_ONE_SERVER_MAY_OVERSHOOT, `${store.commandsSent} commands`);
  assert.equal(await read(), null);
  assert.equal((await visit(server)).ok, true);
});

test('a caller who is already refused costs a server no more commands until the window ends', async () => {
  for (const tier of /** @type {const} */ (['fast', 'deep', 'session', 'read'])) {
    const store = sharedStore();
    const server = store.startServer();
    let last = await checkFrom(server, '203.0.113.9', tier);
    while (last.allowed) last = await checkFrom(server, '203.0.113.9', tier);
    const before = store.commandsSent;
    const again = await checkFrom(server, '203.0.113.9', tier);
    assert.equal(store.commandsSent, before, tier);
    assert.deepEqual({ ...again, used: 0, caller: null }, { ...last, used: 0, caller: null }, tier);
    assert.equal(again.caller?.used, Number(last.caller?.used) + 1, `${tier}: a refusal still counts`);
    assert.equal((await checkFrom(server, '203.0.113.9', tier, NEXT_DAY)).allowed, true, tier);
  }
});

test('a flood of audits from new addresses stops at the site limit, and each server then refuses for nothing', async () => {
  const store = sharedStore();
  const servers = startServers(store, 20);
  let allowed = 0;
  let last;
  for (let i = 0; i < 10_000; i += 1) {
    last = await checkFrom(servers[i % servers.length], `10.0.${i >> 8}.${i & 255}`);
    if (last.allowed) allowed += 1;
  }
  assert.equal(allowed, DEFAULT_GLOBAL_PER_DAY);
  assert.equal(last?.allowed === false && last.scope, 'global');
  assert.equal(store.commandsSent, (DEFAULT_GLOBAL_PER_DAY + servers.length) * 4);
});

test('a refund forgets remembered refusals, so a returned deep audit can be used', async () => {
  const store = sharedStore();
  const server = store.startServer();
  const charged = [];
  for (let i = 0; i < 3; i += 1) charged.push(await checkFrom(server, '203.0.113.9', 'deep'));
  assert.deepEqual(charged.map(({ allowed }) => allowed), [true, true, false]);
  for (const verdict of charged.slice(0, 2)) {
    assert.ok(verdict.allowed && verdict.charged && verdict.reuse);
    await refundReusedStart({ charged: verdict.charged, reuse: verdict.reuse, env: ENV, fetchImpl: server });
  }
  assert.equal((await checkFrom(server, '203.0.113.9', 'deep')).allowed, true);
});

test('the counters a server remembers are bounded, and the site limit is never the one dropped', async () => {
  const store = sharedStore();
  const server = store.startServer();
  for (let i = 0; i < DEFAULT_GLOBAL_PER_DAY + MAX_COUNTERS_IN_MEMORY + 1_000; i += 1) await checkFrom(server, `10.${i >> 16}.${(i >> 8) & 255}.${i & 255}`);
  assert.equal((await checkFrom(server, '198.51.100.1')).allowed, false);
  assert.equal(store.commandsSent, (DEFAULT_GLOBAL_PER_DAY + 1) * 4);
});
