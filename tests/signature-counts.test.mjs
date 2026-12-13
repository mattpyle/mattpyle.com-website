import assert from 'node:assert/strict';
import test from 'node:test';
import { sign } from 'web-bot-auth';
import { signerFromJWK } from 'web-bot-auth/crypto';
import {
  DAYS_KEY,
  MAX_UNVERIFIED_HOST_LENGTH,
  MAX_UNVERIFIED_NEW_HOSTS_PER_DAY,
  NO_HOST,
  OTHER_SIGNER_HOST,
  dayKeyFor,
  parseUnverifiedField,
  recordHit,
  signersKeyFor,
  unverifiedHostField,
  unverifiedKeyFor,
} from '../src/lib/agent-hits.mjs';
import { flattenUnverifiedHashes, hourStart, epochHour } from '../src/lib/agent-traffic.mjs';
import { buildActivity } from '../src/lib/activity-summary.mjs';
import { DIRECTORY_PATH, createKeyCache, describeSignatureAgent, identifyRequest } from '../src/lib/web-bot-auth.mjs';

const NOW = new Date('2026-12-12T12:34:00.000Z');
const TODAY = '2026-12-12';
const YESTERDAY = '2026-12-11';
const HOUR = '12';
const STORE_ENV = { UPSTASH_REDIS_REST_URL: 'https://store.example', UPSTASH_REDIS_REST_TOKEN: 't' };
const PAGE = 'https://www.mattpyle.com/llms.txt';
const CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

async function throwawayKey() {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const { kty, crv, x, d } = await crypto.subtle.exportKey('jwk', pair.privateKey);
  return { privateJwk: { kty, crv, x, d }, publicJwk: { kty, crv, x } };
}

async function signedRequest({ url = PAGE, privateJwk, agent, ua = 'curl/8.7.1' }) {
  const unsigned = new Request(url, { headers: { 'Signature-Agent': agent, 'User-Agent': ua } });
  const fields = await sign(unsigned, {
    signer: await signerFromJWK(privateJwk),
    label: 'sig1',
    created: NOW,
    expires: new Date(NOW.getTime() + 300_000),
    additionalComponents: ['@path'],
  });
  return new Request(url, {
    headers: {
      'User-Agent': ua,
      'Signature-Agent': agent,
      'Signature-Input': fields.signatureInput,
      Signature: fields.signature,
    },
  });
}

function documents(byUrl) {
  return async (url) => {
    const doc = byUrl[String(url)];
    if (!doc) return new Response('not found', { status: 404 });
    return new Response(JSON.stringify(doc.body), {
      status: 200,
      headers: { 'Content-Type': doc.type ?? 'application/http-message-signatures-directory+json' },
    });
  };
}

function fakeStore({ hashKeys = {}, failReads = false } = {}) {
  const pipelines = [];
  const fetchImpl = async (_url, init) => {
    const commands = JSON.parse(init.body);
    pipelines.push(commands);
    const reads = commands.every(([name]) => name === 'HKEYS');
    if (reads && failReads) return new Response('down', { status: 503 });
    const results = commands.map(([name, key]) => ({ result: name === 'HKEYS' ? (hashKeys[key] ?? []) : 1 }));
    return new Response(JSON.stringify(results), { status: 200 });
  };
  const writes = () => pipelines.filter((commands) => !commands.every(([name]) => name === 'HKEYS')).flat();
  return { fetchImpl, pipelines, writes };
}

async function record({ request, event = 'surface', path = '/llms.txt', fetchDocuments, store }) {
  const identity = await identifyRequest(request, { cache: createKeyCache(), fetchImpl: fetchDocuments, now: NOW });
  const result = await recordHit({
    event,
    path,
    ua: request.headers.get('user-agent'),
    identity,
    now: NOW,
    env: STORE_ENV,
    fetchImpl: store.fetchImpl,
  });
  return { identity, result };
}

function failing(agent, ua = 'curl/8.7.1') {
  return new Request(PAGE, {
    headers: { 'User-Agent': ua, 'Signature-Agent': agent, 'Signature-Input': 'sig1=();created=1', Signature: 'sig1=:AA==:' },
  });
}

test('each of the six probe forms lands in the verified signers count or in the unverified count by its form', async () => {
  const { privateJwk, publicJwk } = await throwawayKey();
  const origin = 'https://signer.example';
  const card = `${origin}/.well-known/signature-agent-card`;
  const fetchDocuments = documents({
    [`${origin}${DIRECTORY_PATH}`]: { body: { keys: [publicJwk] } },
    [`${origin}/keys.json`]: { body: { keys: [publicJwk] }, type: 'application/jwk-set+json' },
    [card]: { body: { client_id: card, client_name: 'Probe', jwks_uri: `${origin}/keys.json` }, type: 'application/json' },
  });

  const probes = [
    [`"${origin}"`, signersKeyFor(TODAY), `${HOUR}|signer.example`],
    [`sig1="${origin}"`, signersKeyFor(TODAY), `${HOUR}|signer.example`],
    [`sig1="${origin}/keys.json"`, signersKeyFor(TODAY), `${HOUR}|signer.example`],
    [`sig1="${origin}";type=directory`, unverifiedKeyFor(TODAY), `${HOUR}|signer.example|member-directory`],
    [`sig1="${origin}/keys.json";type=jwks_uri`, unverifiedKeyFor(TODAY), `${HOUR}|signer.example|member-jwks-uri`],
    [`sig1="${card}";type=cimd`, signersKeyFor(TODAY), `${HOUR}|signer.example`],
  ];

  for (const [agent, key, field] of probes) {
    const store = fakeStore();
    const request = await signedRequest({ privateJwk, agent });
    await record({ request, fetchDocuments, store });
    const counted = store.writes().filter(([name, written]) => name === 'HINCRBY' && written !== dayKeyFor(TODAY));
    assert.deepEqual(counted, [['HINCRBY', key, field, '1']], agent);
  }
});

test('the form is read from the header first member, and the host only from a usable https URI', () => {
  const cases = [
    ['"https://signer.example"', 'string', 'signer.example'],
    ['sig1="https://Signer.Example/path"', 'member', 'signer.example'],
    ['sig1="https://signer.example";type=directory', 'member-directory', 'signer.example'],
    ['sig1="https://signer.example";type=jwks_uri', 'member-jwks-uri', 'signer.example'],
    ['sig1="https://signer.example";type=cimd', 'member-cimd', 'signer.example'],
    ['sig1="https://signer.example";type=cimd;foo=1', 'member-other', 'signer.example'],
    ['sig1="https://signer.example";type=directory, sig2="https://second.example"', 'member-directory', 'signer.example'],
    ['((((', 'unparsed', null],
    ['', 'unparsed', null],
    ['"https://signer.example";foo=1', 'unparsed', null],
    ['sig1="http://signer.example"', 'member', null],
    ['sig1="https://signer.example:8443"', 'member', null],
    ['sig1="https://203.0.113.9"', 'member', null],
    ['sig1="https://localhost"', 'member', null],
  ];
  for (const [header, form, host] of cases) {
    assert.deepEqual(describeSignatureAgent(header), { form, host }, header);
  }
});

test('a request with no Signature-Agent header writes no unverified count and costs no read', async () => {
  const store = fakeStore();
  const request = new Request(PAGE, { headers: { 'User-Agent': 'curl/8.7.1', Signature: 'sig1=:AA==:' } });
  const { identity } = await record({ request, fetchDocuments: documents({}), store });
  assert.equal(identity.unverified, null);
  assert.equal(store.pipelines.length, 1);
  assert.ok(store.writes().every(([, key]) => key !== unverifiedKeyFor(TODAY)));
});

test('a failed signature leaves the classification and the hit write as they were', async () => {
  const plain = fakeStore();
  await record({ request: new Request(PAGE, { headers: { 'User-Agent': 'curl/8.7.1' } }), fetchDocuments: documents({}), store: plain });
  const failed = fakeStore();
  const { identity } = await record({ request: failing('sig1="https://signer.example"'), fetchDocuments: documents({}), store: failed });

  assert.equal(identity.verification, 'claimed');
  assert.equal(identity.family, 'curl');
  const hitWrites = failed.writes().filter(([, key]) => key !== unverifiedKeyFor(TODAY));
  assert.deepEqual(hitWrites, plain.writes());
});

test('ChatGPT agent with a Chrome user agent and a failing signature is counted under chatgpt.com, and no page hit is written', async () => {
  const store = fakeStore();
  const { identity, result } = await record({
    request: failing('sig="https://chatgpt.com"', CHROME),
    event: 'page',
    path: '/about/',
    fetchDocuments: documents({}),
    store,
  });

  assert.equal(identity.family, 'browser');
  assert.equal(result.reason, 'not-a-bot');
  assert.equal(store.pipelines.length, 1, 'a known signer host is named without a read');
  assert.deepEqual(store.writes(), [
    ['HINCRBY', unverifiedKeyFor(TODAY), `${HOUR}|chatgpt.com|member`, '1'],
    ['SADD', DAYS_KEY, TODAY],
  ]);
});

test('a plain browser page view writes nothing at all', async () => {
  const store = fakeStore();
  const { result } = await record({
    request: new Request('https://www.mattpyle.com/about/', { headers: { 'User-Agent': CHROME } }),
    event: 'page',
    path: '/about/',
    fetchDocuments: documents({}),
    store,
  });
  assert.equal(result.reason, 'not-a-bot');
  assert.equal(store.pipelines.length, 0);
});

test('bound 1: a flood of failed signatures never writes to the signers key and never fills its cap', async () => {
  const store = fakeStore();
  for (let index = 0; index < 40; index += 1) {
    await record({ request: failing(`sig1="https://flood${index}.example"`), fetchDocuments: documents({}), store });
  }
  const written = store.writes().map(([, key]) => key);
  assert.ok(!written.includes(signersKeyFor(TODAY)));
  assert.ok(written.includes(unverifiedKeyFor(TODAY)));
});

test('bound 2: a host that is not a usable https name, or longer than the limit, is written as no-host with no read', async () => {
  const long = `${'a'.repeat(MAX_UNVERIFIED_HOST_LENGTH - '.example'.length + 1)}.example`;
  assert.equal(long.length, MAX_UNVERIFIED_HOST_LENGTH + 1);
  for (const agent of ['sig1="https://203.0.113.9"', 'sig1="https://signer.example:8443"', '((((', `sig1="https://${long}"`]) {
    const store = fakeStore();
    await record({ request: failing(agent), fetchDocuments: documents({}), store });
    const [, , field] = store.writes().find(([, key]) => key === unverifiedKeyFor(TODAY));
    assert.equal(parseUnverifiedField(field).host, NO_HOST, agent);
    assert.equal(store.pipelines.length, 1, agent);
  }
});

test('bound 3: past the day cap of new hosts, a new host is written as other-host and its form still counts', async () => {
  const seen = Array.from({ length: MAX_UNVERIFIED_NEW_HOSTS_PER_DAY }, (_, index) => `${HOUR}|seen${index}.example|string`);
  const store = fakeStore({ hashKeys: { [unverifiedKeyFor(TODAY)]: [...seen, `${HOUR}|no-host|unparsed`, `${HOUR}|other-host|member`] } });
  await record({ request: failing('sig1="https://late.example";type=directory'), fetchDocuments: documents({}), store });
  await record({ request: failing('sig1="https://seen3.example"'), fetchDocuments: documents({}), store });

  const fields = store.writes().filter(([, key]) => key === unverifiedKeyFor(TODAY)).map(([, , field]) => field);
  assert.deepEqual(fields, [`${HOUR}|${OTHER_SIGNER_HOST}|member-directory`, `${HOUR}|seen3.example|member`]);

  const oneShort = fakeStore({ hashKeys: { [unverifiedKeyFor(TODAY)]: seen.slice(1) } });
  await record({ request: failing('sig1="https://late.example"'), fetchDocuments: documents({}), store: oneShort });
  assert.ok(oneShort.writes().some(([, key, field]) => key === unverifiedKeyFor(TODAY) && field === `${HOUR}|late.example|member`));
});

test('bound 4: a host that verified today or yesterday, or a signer the site names, is named past the cap', async () => {
  const full = Array.from({ length: MAX_UNVERIFIED_NEW_HOSTS_PER_DAY }, (_, index) => `${HOUR}|junk${index}.example|string`);
  const store = fakeStore({
    hashKeys: {
      [unverifiedKeyFor(TODAY)]: full,
      [signersKeyFor(TODAY)]: [`03|crawler.example`],
      [signersKeyFor(YESTERDAY)]: [`22|ahrefs.example`],
    },
  });
  for (const host of ['crawler.example', 'ahrefs.example', 'agent.bot.goog']) {
    await record({ request: failing(`sig1="https://${host}";type=directory`), fetchDocuments: documents({}), store });
  }
  const fields = store.writes().filter(([, key]) => key === unverifiedKeyFor(TODAY)).map(([, , field]) => field);
  assert.deepEqual(fields, [
    `${HOUR}|crawler.example|member-directory`,
    `${HOUR}|ahrefs.example|member-directory`,
    `${HOUR}|agent.bot.goog|member-directory`,
  ]);
  const reads = store.pipelines.filter((commands) => commands.every(([name]) => name === 'HKEYS'));
  assert.deepEqual(reads[0], [
    ['HKEYS', unverifiedKeyFor(TODAY)],
    ['HKEYS', signersKeyFor(TODAY)],
    ['HKEYS', signersKeyFor(YESTERDAY)],
  ]);
  assert.equal(reads.length, 2, 'the named signer costs no read');
});

test('bound 4: an always-named host does not use up a first-come slot', () => {
  const seen = ['a.example', 'b.example', 'c.example', 'd.example', 'e.example', 'f.example', 'g.example', 'crawler.example'];
  assert.equal(unverifiedHostField('new.example', { seen, alwaysNamed: ['crawler.example'] }), 'new.example');
  assert.equal(unverifiedHostField('new.example', { seen: [...seen, 'h.example'], alwaysNamed: ['crawler.example'] }), OTHER_SIGNER_HOST);
});

test('bound 5: when the cap read fails, the failure is still counted, as other-host', async () => {
  const store = fakeStore({ failReads: true });
  await record({ request: failing('sig1="https://signer.example";type=jwks_uri'), fetchDocuments: documents({}), store });
  const fields = store.writes().filter(([, key]) => key === unverifiedKeyFor(TODAY)).map(([, , field]) => field);
  assert.deepEqual(fields, [`${HOUR}|${OTHER_SIGNER_HOST}|member-jwks-uri`]);
});

test('a field the reader would not have written is dropped, and the summary shows 24 hours and 7 days only', () => {
  const nowHour = epochHour(NOW);
  const dayOf = (hoursAgo) => hourStart(nowHour - hoursAgo).toISOString().slice(0, 10);
  const hourOf = (hoursAgo) => hourStart(nowHour - hoursAgo).toISOString().slice(11, 13);
  const hashes = new Map();
  for (const [hoursAgo, rest, count] of [
    [30, 'signer.example|member-directory', 1],
    [0, 'signer.example|member-directory', 2],
    [200, 'signer.example|member-directory', 9],
    [1, 'bad|member', 5],
    [1, 'signer.example|no-such-form', 5],
  ]) {
    const day = dayOf(hoursAgo);
    const fields = hashes.get(day) ?? {};
    fields[`${hourOf(hoursAgo)}|${rest}`] = String(count);
    hashes.set(day, fields);
  }
  const rows = flattenUnverifiedHashes([...hashes].map(([day, fields]) => ({ day, fields })));
  const activity = buildActivity([], NOW, { unverified: rows });
  assert.deepEqual(activity.unverified.rows, [
    { host: 'signer.example', form: 'member-directory', day: 2, week: 3, lastHour: nowHour },
  ]);
  assert.deepEqual(activity.unverified.totals, { day: 2, week: 3 });
});

test('each signer row carries its 24-hour count and the hour it last verified', () => {
  const nowHour = epochHour(NOW);
  const activity = buildActivity([], NOW, {
    signers: [
      { hour: nowHour - 30, host: 'crawler.example', count: 5 },
      { hour: nowHour - 3, host: 'crawler.example', count: 2 },
      { hour: nowHour - 50, host: 'quiet.example', count: 1 },
    ],
  });
  const rows = activity.signers.rows.map(({ host, day, lastHour }) => ({ host, day, lastHour }));
  assert.deepEqual(rows, [
    { host: 'crawler.example', day: 2, lastHour: nowHour - 3 },
    { host: 'quiet.example', day: 0, lastHour: nowHour - 50 },
  ]);
});
