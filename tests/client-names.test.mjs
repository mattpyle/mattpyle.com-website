import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_BOT_NAMES_PER_DAY,
  botNameFrom,
  botNamesKeyFor,
  classifyClient,
  dayKeyFor,
  isSelfAuditUa,
  parseHitField,
  parseMonthField,
  recordHit,
  signersKeyFor,
} from '../src/lib/agent-hits.mjs';
import { epochHour, flattenSignerHashes, flattenTraffic } from '../src/lib/agent-traffic.mjs';
import { buildActivity, nameSigners } from '../src/lib/activity-summary.mjs';
import { buildActivityView } from '../src/lib/activity-view.mjs';
import { classifyVerification } from '../src/lib/web-bot-auth.mjs';

const NOW = new Date('2026-12-30T12:34:00.000Z');
const NOW_HOUR = epochHour(NOW);
const TODAY = '2026-12-30';
const STORE_ENV = { UPSTASH_REDIS_REST_URL: 'https://store.example', UPSTASH_REDIS_REST_TOKEN: 't' };
const EXAMPLE_BOT = 'Mozilla/5.0 (compatible; ExampleBot/2.1; +https://example.com/bot)';

function memoryStore() {
  /** @type {Record<string, Record<string, string>>} */
  const hashes = {};
  const fetchImpl = async (_url, init) => {
    const results = JSON.parse(init.body).map(([command, key, field, by]) => {
      if (command === 'HKEYS') return { result: Object.keys(hashes[key] ?? {}) };
      if (command === 'HINCRBY') {
        hashes[key] ??= {};
        hashes[key][field] = String(Number(hashes[key][field] ?? 0) + Number(by));
      }
      return { result: 1 };
    });
    return new Response(JSON.stringify(results), { status: 200 });
  };
  return { hashes, fetchImpl };
}

function record(store, ua, { path = '/robots.txt', identity = classifyVerification({ ua }) } = {}) {
  return recordHit({ event: 'surface', path, ua, identity, now: NOW, env: STORE_ENV, fetchImpl: store.fetchImpl });
}

function rowsIn(store) {
  return flattenTraffic({
    dayHashes: [{ day: TODAY, fields: store.hashes[dayKeyFor(TODAY)] ?? {} }],
    botNameHashes: [{ day: TODAY, fields: store.hashes[botNamesKeyFor(TODAY)] ?? {} }],
  });
}

/** @param {ReturnType<typeof memoryStore>} store */
function signersIn(store) {
  return flattenSignerHashes([{ day: TODAY, fields: store.hashes[signersKeyFor(TODAY)] ?? {} }]);
}

test('a bot name is the product name in the user agent, and never its contact details', () => {
  const cases = [
    [EXAMPLE_BOT, 'examplebot'],
    ['ExampleBot/1.0', 'examplebot'],
    ['Mozilla/5.0 (compatible;PetalBot;+https://webmaster.example/site/petalbot)', 'petalbot'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 (compatible; meta-webindexer/1.1 (+https://developers.example/crawler))', 'meta-webindexer'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36 WebMCPRegistryBot/1.0 (+https://wmcp.example/api#bot)', 'webmcpregistrybot'],
    ['Mozilla/5.0 (compatible; MJ12bot/v1.4.8; http://mj12bot.example/)', 'mj12bot'],
    ['agent-tools.cloud-crawler/0.1 (+https://agent-tools.example/bot)', 'agent-tools-cloud-crawler'],
    ['FoundryBot/1.0 (person@example.com)', 'foundrybot'],
    ['(person@crawler.example)', null],
    ['Mozilla/5.0 (+https://example.com/bot)', null],
    ['steward-audit bot', null],
    ['Mozilla/5.0 (compatible; crawler/1.0)', null],
    [`${'a'.repeat(80)}bot/1.0`, null],
    ['', null],
    [null, null],
  ];
  for (const [ua, name] of cases) assert.equal(botNameFrom(ua), name, String(ua));
});

test('a self-reported name cannot pass for a verified host, because it never holds a dot', () => {
  assert.equal(botNameFrom('ahrefs.com/1.0 (crawler)'), 'ahrefs-com');
});

test('an unsigned bot is counted once, under its own name, from the write to the read', async () => {
  const store = memoryStore();
  await record(store, EXAMPLE_BOT);
  await record(store, EXAMPLE_BOT);
  await record(store, 'Mozilla/5.0 (+https://example.com/bot)');

  const rows = rowsIn(store).map(({ family, verification, path, count }) => [family, verification, path, count]);
  assert.deepEqual(rows, [
    ['examplebot', 'self-reported', '/robots.txt', 2],
    ['other-bot', 'self-reported', '/robots.txt', 1],
  ]);
});

test('names past the day cap stay under other-bot, while a name already seen keeps counting', async () => {
  const store = memoryStore();
  const name = (/** @type {number} */ n) => `x${String.fromCharCode(97 + (n % 26))}${String.fromCharCode(97 + Math.floor(n / 26))}bot`;
  for (let n = 0; n <= MAX_BOT_NAMES_PER_DAY; n += 1) await record(store, `${name(n)}/1.0`);
  await record(store, `${name(0)}/1.0`);

  const counts = new Map(rowsIn(store).map(({ family, count }) => [family, count]));
  assert.equal(counts.get('other-bot'), 1);
  assert.equal(counts.get(name(0)), 2);
  assert.equal(counts.size, MAX_BOT_NAMES_PER_DAY + 1);
});

test('a listed bot, a tool, a browser and a signed bot write no name', async () => {
  const store = memoryStore();
  await record(store, 'GPTBot/1.2');
  await record(store, 'curl/8.7.1');
  await record(store, 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/141.0.0.0 Safari/537.36');
  await record(store, EXAMPLE_BOT, {
    identity: { family: 'other-bot', verification: 'signed', signerHost: 'signer.example' },
  });
  assert.equal(store.hashes[botNamesKeyFor(TODAY)], undefined);
});

test('a page visit counts when its signature verified, whatever its user agent says, and is named by its host', async () => {
  const chrome = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/141.0.0.0 Safari/537.36';
  const visit = (/** @type {string} */ ua, /** @type {string} */ verification, /** @type {string | null} */ signerHost) => {
    const store = memoryStore();
    const identity = { family: classifyClient(ua), verification, signerHost };
    return recordHit({ event: 'page', path: '/about/', ua, identity, now: NOW, env: STORE_ENV, fetchImpl: store.fetchImpl }).then(
      ({ ok }) => ({ ok, rows: tallied(nameSigners(rowsIn(store), signersIn(store))) })
    );
  };
  for (const ua of [chrome, 'Unrecognised/1.0']) {
    assert.deepEqual(await visit(ua, 'signed', 'signer.example'), { ok: true, rows: [['signer.example', 'signed', 1]] }, ua);
    assert.deepEqual(await visit(ua, '', null), { ok: false, rows: [] }, ua);
  }
});

test('counts stored under the old word claimed are read as self-reported', () => {
  assert.equal(parseHitField('06|surface|curl|/llms.txt|claimed')?.verification, 'self-reported');
  assert.equal(parseMonthField('surface|curl|/llms.txt|claimed')?.verification, 'self-reported');
});

/**
 * @param {string} family
 * @param {number} count
 * @param {string} [verification]
 */
function clientRow(family, count, verification = 'signed') {
  return { hour: NOW_HOUR - 1, event: 'surface', family, path: '/robots.txt', verification, count };
}

/** @param {Array<{ family: string, verification?: string, count: number }>} rows */
const tallied = (rows) => rows.map(({ family, verification, count }) => [family, verification, count]);

test('verified hosts take the signed hits of clients the site does not list, and no others', () => {
  const rows = [
    clientRow('steward-audit', 6),
    clientRow('other-bot', 4),
    clientRow('curl', 1),
    clientRow('other-bot', 9, 'self-reported'),
  ];
  const signers = [
    { hour: NOW_HOUR - 1, host: 'signer.example', count: 3 },
    { hour: NOW_HOUR - 1, host: 'second.example', count: 2 },
  ];
  const named = tallied(nameSigners(rows, signers));
  assert.deepEqual(named, [
    ['steward-audit', 'signed', 6],
    ['other-bot', 'self-reported', 9],
    ['signer.example', 'signed', 3],
    ['second.example', 'signed', 1],
    ['second.example', 'signed', 1],
  ]);
});

test('an hour with more verified hosts than signed hits stays unnamed, so nothing is counted twice', () => {
  const rows = [clientRow('other-bot', 2)];
  assert.deepEqual(nameSigners(rows, [{ hour: NOW_HOUR - 1, host: 'signer.example', count: 3 }]), rows);
});

test('hosts past the day cap stay under the unnamed client', () => {
  const signers = [
    { hour: NOW_HOUR - 1, host: 'signer.example', count: 1 },
    { hour: NOW_HOUR - 1, host: 'other-host', count: 1 },
  ];
  assert.deepEqual(tallied(nameSigners([clientRow('other-bot', 2)], signers)), [
    ['signer.example', 'signed', 1],
    ['other-bot', 'signed', 1],
  ]);
});

test('the page and its data files name a signer once, keep the total, and give it no all-time count', () => {
  const rows = [clientRow('other-bot', 3), { ...clientRow('other-bot', 40), hour: null }];
  const signers = [{ hour: NOW_HOUR - 1, host: 'signer.example', count: 3 }];

  const { external } = buildActivityView(rows, NOW, { signers }).windows['7d'];
  assert.deepEqual(external.clients.map(({ name, ver, count }) => [name, ver, count]), [['signer.example', 'signed', 3]]);
  assert.equal(external.unnamedClients.total, 0);
  assert.equal(external.headline.requests, 3);
  assert.deepEqual(external.flow.tableRows.map(({ caller, check }) => [caller, check]), [['Named bots', 'Signed']]);

  const { clients } = buildActivity(rows, NOW, { signers });
  assert.deepEqual(
    clients.rows.map(({ family, week, recorded }) => [family, week, recorded]),
    [
      ['signer.example', 3, null],
      ['other-bot', 0, 43],
    ]
  );
});

test("the audit consultant's own requests are self-audits, so they stay out of the outside counts", () => {
  const ua = 'audit-consultant/0.1.0 (+https://www.mattpyle.com/steward)';
  assert.equal(classifyClient(ua), 'audit-consultant');
  assert.equal(isSelfAuditUa(ua), true);
});
