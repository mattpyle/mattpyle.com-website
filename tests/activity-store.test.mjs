import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CLOSED_DAYS_KEY,
  DAYS_KEY,
  a2aKeyFor,
  dayKeyFor,
  mcpKeyFor,
  monthKeyFor,
  signersKeyFor,
  unverifiedKeyFor,
} from '../src/lib/agent-hits.mjs';
import { flattenTraffic, readAgentTraffic, summarizeTraffic } from '../src/lib/agent-traffic.mjs';

const STORE_ENV = { UPSTASH_REDIS_REST_URL: 'https://store.example', UPSTASH_REDIS_REST_TOKEN: 't' };
const NOW = new Date('2026-12-31T08:41:00.000Z');
const MS_PER_DAY = 86_400_000;

/** @param {number} back */
const dayBack = (back, from = NOW) => new Date(from.getTime() - back * MS_PER_DAY).toISOString().slice(0, 10);

function memoryStore() {
  /** @type {Map<string, Map<string, string>>} */
  const hashes = new Map();
  /** @type {Map<string, Set<string>>} */
  const sets = new Map();
  /** @type {Map<string, number>} */
  const counters = new Map();
  const store = { counters, hashes, sets, commandsSent: 0, refuse: (/** @type {string} */ _name) => false, fetchImpl };

  /** @param {string} key */
  const hash = (key) => hashes.get(key) ?? hashes.set(key, new Map()).get(key);
  /** @param {string} key */
  const set = (key) => sets.get(key) ?? sets.set(key, new Set()).get(key);

  /** @type {Record<string, (key: string, ...args: string[]) => unknown>} */
  const answers = {
    SMEMBERS: (key) => [...set(key)],
    SADD: (key, member) => set(key).add(member).size,
    SREM: (key, member) => Number(set(key).delete(member)),
    HGETALL: (key) => [...hash(key)].flat(),
    HSET: (key, ...pairs) => {
      for (let i = 0; i < pairs.length; i += 2) hash(key).set(pairs[i], pairs[i + 1]);
      return pairs.length / 2;
    },
    HDEL: (key, ...fields) => fields.filter((field) => hash(key).delete(field)).length,
    HINCRBY: (key, field, by) => {
      const next = Number(hash(key).get(field) ?? 0) + Number(by);
      hash(key).set(field, String(next));
      return next;
    },
    DEL: (key) => Number(hashes.delete(key)),
    INCRBY: (key, by) => {
      const next = (counters.get(key) ?? 0) + Number(by);
      counters.set(key, next);
      return next;
    },
    EXPIRE: () => 1,
    SET: () => 'OK',
  };

  /**
   * @param {string} _url
   * @param {{ body: string }} init
   */
  async function fetchImpl(_url, init) {
    const commands = JSON.parse(init.body);
    store.commandsSent += commands.length;
    if (commands.some(([name]) => store.refuse(name))) return new Response('down', { status: 503 });
    return Response.json(commands.map(([name, ...args]) => ({ result: answers[name](...args) })));
  }
  return store;
}

/**
 * @param {ReturnType<typeof memoryStore>} store
 * @param {string} day
 * @param {number} count
 */
function recordDay(store, day, count) {
  store.sets.set(DAYS_KEY, (store.sets.get(DAYS_KEY) ?? new Set()).add(day));
  store.hashes.set(dayKeyFor(day), new Map([['06|surface|curl|/llms.txt|self-reported', String(count)]]));
  store.hashes.set(signersKeyFor(day), new Map([['06|signer.example', '1']]));
  store.hashes.set(mcpKeyFor(day), new Map([['06|method|tools/list', '2']]));
  store.hashes.set(a2aKeyFor(day), new Map([['06|method|SendMessage', '3']]));
  store.hashes.set(unverifiedKeyFor(day), new Map([['06|no-host|unparsed', '4']]));
}

/** @param {number} days */
function storeWithDays(days) {
  const store = memoryStore();
  for (let back = 0; back < days; back += 1) recordDay(store, dayBack(back), back + 1);
  return store;
}

/** @param {ReturnType<typeof memoryStore>} store */
async function render(store, now = NOW) {
  store.commandsSent = 0;
  const traffic = await readAgentTraffic({ env: STORE_ENV, now, fetchImpl: store.fetchImpl });
  assert.equal(traffic.ok, true);
  return { traffic, commands: store.commandsSent };
}

/** @param {Awaited<ReturnType<typeof render>>['traffic']} traffic */
const totalOf = (traffic, now = NOW) => summarizeTraffic(flattenTraffic(traffic), now).totals.total;

test('a render costs the same few store commands however many finished days are stored', async () => {
  const costs = [];
  for (const days of [3, 30, 60]) {
    const store = storeWithDays(days);
    await render(store);
    costs.push((await render(store)).commands);
  }
  assert.deepEqual(costs, [11, 11, 11]);
});

test('the counts are the same before a finished day is saved, after it, and when the saved copy is damaged', async () => {
  const store = storeWithDays(60);
  const { traffic: unsaved } = await render(store);
  const { traffic: saved } = await render(store);
  assert.deepEqual(saved, unsaved);
  assert.equal(totalOf(saved), (60 * 61) / 2);

  const copies = store.hashes.get(CLOSED_DAYS_KEY);
  const intact = new Map(copies);
  copies.set(dayBack(2), '{"hits":{"06|surf');
  copies.set(dayBack(3), '{"hits":{}}');
  copies.set(dayBack(4), 'null');
  assert.deepEqual((await render(store)).traffic, unsaved);
  assert.deepEqual(new Map([...copies].sort()), new Map([...intact].sort()), 'the damaged copies are written again');
});

test('a day is still read live in the first hour after it ends, so a late write is counted', async () => {
  const store = storeWithDays(3);
  const justAfterMidnight = new Date(`${dayBack(0)}T00:20:00.000Z`);
  await render(store, justAfterMidnight);
  recordDay(store, dayBack(1), 50);

  assert.equal(totalOf((await render(store)).traffic), 1 + 50 + 3);
});

test('a day folded into its month leaves the saved copies and is counted once', async () => {
  const store = storeWithDays(60);
  await render(store);
  const later = new Date(NOW.getTime() + 10 * MS_PER_DAY);
  const total = (60 * 61) / 2;

  for (const visit of ['folds the day', 'reads the month', 'reads it again']) {
    assert.equal(totalOf((await render(store, later)).traffic, later), total, visit);
  }
  const oldest = dayBack(59);
  assert.equal(store.hashes.get(CLOSED_DAYS_KEY).has(oldest), false);
  assert.equal(store.sets.get(DAYS_KEY).has(oldest), false);
  assert.ok(store.hashes.get(monthKeyFor(oldest.slice(0, 7))).size > 0);
});

test('a fold reads the original day, never the saved copy', async () => {
  const store = storeWithDays(60);
  await render(store);
  const oldest = dayBack(59);
  store.hashes.get(CLOSED_DAYS_KEY).set(oldest, JSON.stringify({ hits: {}, signers: {}, mcp: {}, a2a: {}, unverified: {} }));

  const later = new Date(NOW.getTime() + 5 * MS_PER_DAY);
  await render(store, later);
  assert.equal(totalOf((await render(store, later)).traffic, later), (60 * 61) / 2);
});

test('a store that refuses the saved copy still answers the render', async () => {
  const store = storeWithDays(5);
  store.refuse = (name) => name === 'HSET';
  assert.equal(totalOf((await render(store)).traffic), 15);
});
