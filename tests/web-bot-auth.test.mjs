import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSignatureAgentHeader, sign } from 'web-bot-auth';
import { signerFromJWK, verifierFromJWK } from 'web-bot-auth/crypto';
import {
  ACCEPT_SIGNATURE,
  DIRECTORY_PATH,
  KNOWN_SIGNERS,
  MAX_DIRECTORY_FETCHES_PER_HOUR,
  NEGATIVE_TTL_MS,
  DIRECTORY_TTL_MS,
  classifyVerification,
  createKeyCache,
  fetchableUrl,
  identifyRequest,
  inPublishedRange,
  keyDirectoryForBareOrigin,
  parseAddress,
  rangeFamilies,
  resolveMember,
  signatureLabels,
  signerHostFor,
  usableSignatureAgent,
  verifiersForMember,
  verifiersFromKeySet,
  verifyRequestSignature,
} from '../src/lib/web-bot-auth.mjs';
import { signedWithAnyAgent } from './helpers/any-agent-signature.mjs';
import { importAttributesIn, modulesReachedFrom } from './helpers/import-graph.mjs';
import { isKnownFamily } from '../src/lib/agent-hits.mjs';
import { SOURCES, normaliseRangeList, renderRangesModule } from '../scripts/refresh-bot-ranges.mjs';
import { BOT_RANGES } from '../src/data/bot-ranges.mjs';

const botRanges = BOT_RANGES;
const vercelConfig = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));

const CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
const GOOGLE_AGENT =
  'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)';

async function throwawayKey() {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const { kty, crv, x, d } = await crypto.subtle.exportKey('jwk', pair.privateKey);
  return { privateJwk: { kty, crv, x, d }, publicJwk: { kty, crv, x } };
}

async function signedRequest({ url, privateJwk, agent, label = 'sig1', ua = 'curl/8.7.1', now = new Date() }) {
  const unsigned = new Request(url, { headers: { 'Signature-Agent': agent, 'User-Agent': ua } });
  const fields = await sign(unsigned, {
    signer: await signerFromJWK(privateJwk),
    label,
    created: now,
    expires: new Date(now.getTime() + 300_000),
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
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url: String(url), init });
    const doc = byUrl[String(url)];
    if (!doc) return new Response('not found', { status: 404 });
    if (doc instanceof Response) return doc;
    return new Response(JSON.stringify(doc.body ?? doc), {
      status: doc.status ?? 200,
      headers: { 'Content-Type': doc.type ?? 'application/http-message-signatures-directory+json' },
    });
  };
  impl.calls = calls;
  return impl;
}

const RFC_TEST_KEY = { kty: 'OKP', crv: 'Ed25519', x: 'JrQLj5P_89iXES9-vFgrIy29clF9CC_oPPsw3c5D0bs' };
const VECTOR_CREATED = new Date(1735689600 * 1000);

const VECTOR_KEY_THUMBPRINT = ['poqkLGiymh_W0uP6PZFw', 'dvez3QJT5SolqXBCW38r0U'].join('-');

const VECTOR_E21 = {
  'Signature-Agent': 'agent2="https://signature-agent.test"',
  'Signature-Input': `sig2=("@authority" "signature-agent";key="agent2");created=1735689600;keyid="${VECTOR_KEY_THUMBPRINT}";alg="ed25519";expires=4889289600;nonce="n9p433xm+NJ3ph3upfBIGmsuwHw387YV7Q/F+6BSpGCVjYCqQw6rznNA8PVVLySrAWsv0hQtFioQb6E1YsauiA==";tag="web-bot-auth"`,
  Signature: 'sig2=:RdNFx5Bj6au3YgAMQL/RzmUlZE8QZLIaXGRpw985hWnwPfMxT228NMk6ehRS1PSl4e8PhbNZACSanGdhEwYCCg==:',
};

const VECTOR_E22 = {
  'Signature-Agent': '"https://signature-agent.test"',
  'Signature-Input': `sig2=("@authority" "signature-agent");created=1735689600;keyid="${VECTOR_KEY_THUMBPRINT}";alg="ed25519";expires=1735693200;nonce="e8N7S2MFd/qrd6T2R3tdfAuuANngKI7LFtKYI/vowzk4lAZYadIX6wW25MwG7DCT9RUKAJ0qVkU0mEeLElW1qg==";tag="web-bot-auth"`,
  Signature: 'sig2=:jdq0SqOwHdyHr9+r5jw3iYZH6aNGKijYp/EstF4RQTQdi5N5YYKrD+mCT1HA1nZDsi6nJKuHxUi/5Syp3rLWBA==:',
};

const FIXED_NOW = new Date('2026-12-12T12:00:00Z');

const RFC_TEST_KEY_STAND_IN = { kty: 'OKP', crv: 'Ed25519', x: '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo' };

const holdsTestKey = async () => [await verifierFromJWK(RFC_TEST_KEY)];

test('draft vector E.2.1, the dictionary Signature-Agent, verifies', async () => {
  const request = new Request('https://example.com/', { headers: VECTOR_E21 });
  const result = await verifyRequestSignature(request, { now: VECTOR_CREATED, verifiersFor: holdsTestKey });
  assert.deepEqual(result, { identifier: `https://signature-agent.test${DIRECTORY_PATH}` });
});

test('draft vector E.2.2, the legacy string Signature-Agent, verifies', async () => {
  const request = new Request('https://example.com/', { headers: VECTOR_E22 });
  const result = await verifyRequestSignature(request, { now: VECTOR_CREATED, verifiersFor: holdsTestKey });
  assert.deepEqual(result, { identifier: `https://signature-agent.test${DIRECTORY_PATH}` });
});

test('a vector with one byte of its signature altered does not verify', async () => {
  const altered = { ...VECTOR_E21, Signature: VECTOR_E21.Signature.replace('RdNF', 'RdNG') };
  const request = new Request('https://example.com/', { headers: altered });
  assert.equal(await verifyRequestSignature(request, { now: VECTOR_CREATED, verifiersFor: holdsTestKey }), null);
});

test('a vector replayed against another authority does not verify', async () => {
  const request = new Request('https://www.mattpyle.com/', { headers: VECTOR_E21 });
  assert.equal(await verifyRequestSignature(request, { now: VECTOR_CREATED, verifiersFor: holdsTestKey }), null);
});

test('the RFC test key is refused when a directory publishes it', async () => {
  assert.equal(await verifiersFromKeySet({ keys: [RFC_TEST_KEY] }), null);
});

test('a request signed with a throwaway key verifies against the directory its URL names', async () => {
  const { privateJwk, publicJwk } = await throwawayKey();
  const request = await signedRequest({
    url: 'https://www.mattpyle.com/llms.txt',
    privateJwk,
    agent: 'sig1="https://signer.example"',
  });
  const fetchImpl = documents({ [`https://signer.example${DIRECTORY_PATH}`]: { keys: [publicJwk] } });

  const identity = await identifyRequest(request, { cache: createKeyCache(), fetchImpl });
  assert.deepEqual(identity, { family: 'curl', verification: 'signed', signerHost: 'signer.example', unverified: null });

  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(fetchImpl.calls[0].url, `https://signer.example${DIRECTORY_PATH}`);
  assert.equal(fetchImpl.calls[0].init.headers.Accept, 'application/http-message-signatures-directory+json');
  assert.equal(fetchImpl.calls[0].init.redirect, 'manual');
});

test('the same request with its signature altered is counted on its user agent alone', async () => {
  const { privateJwk, publicJwk } = await throwawayKey();
  const signed = await signedRequest({
    url: 'https://www.mattpyle.com/llms.txt',
    privateJwk,
    agent: 'sig1="https://signer.example"',
  });
  const headers = new Headers(signed.headers);
  headers.set('Signature', headers.get('Signature').replace(/:(.)/, (_, c) => `:${c === 'A' ? 'B' : 'A'}`));
  const altered = new Request(signed.url, { headers });

  const fetchImpl = documents({ [`https://signer.example${DIRECTORY_PATH}`]: { keys: [publicJwk] } });
  assert.deepEqual(await identifyRequest(altered, { cache: createKeyCache(), fetchImpl }), {
    family: 'curl',
    verification: 'self-reported',
    signerHost: null,
    unverified: { form: 'member', host: 'signer.example', knownSigner: false },
  });
});

test('a key the directory does not publish does not verify, even with a valid signature', async () => {
  const signer = await throwawayKey();
  const other = await throwawayKey();
  const request = await signedRequest({
    url: 'https://www.mattpyle.com/llms.txt',
    privateJwk: signer.privateJwk,
    agent: 'sig1="https://signer.example"',
  });
  const fetchImpl = documents({ [`https://signer.example${DIRECTORY_PATH}`]: { keys: [other.publicJwk] } });
  assert.equal(await verifyRequestSignature(request, { cache: createKeyCache(), fetchImpl }), null);
});

test('a subset of Google-Agent requests is signed under agent.bot.goog, and reads as google-agent, signed', async () => {
  const { privateJwk, publicJwk } = await throwawayKey();
  const request = await signedRequest({
    url: 'https://www.mattpyle.com/writing/accessibility-and-ai/',
    privateJwk,
    label: 'g',
    agent: 'g="https://agent.bot.goog"',
    ua: GOOGLE_AGENT,
    now: FIXED_NOW,
  });
  const fetchImpl = documents({ [`https://agent.bot.goog${DIRECTORY_PATH}`]: { keys: [publicJwk] } });
  assert.deepEqual(await identifyRequest(request, { cache: createKeyCache(), fetchImpl, now: FIXED_NOW }), {
    family: 'google-agent',
    verification: 'signed',
    signerHost: null,
    unverified: null,
  });
});

test('a spoofed Google-Agent signed by its own key is not signed google-agent', async () => {
  const { privateJwk, publicJwk } = await throwawayKey();
  const request = await signedRequest({
    url: 'https://www.mattpyle.com/writing/accessibility-and-ai/',
    privateJwk,
    agent: 'sig1="https://attacker.example"',
    ua: GOOGLE_AGENT,
  });
  const fetchImpl = documents({ [`https://attacker.example${DIRECTORY_PATH}`]: { keys: [publicJwk] } });
  const cache = createKeyCache();

  assert.deepEqual(await identifyRequest(request, { cache, fetchImpl, address: '203.0.113.9' }), {
    family: 'google-agent',
    verification: 'self-reported',
    signerHost: 'attacker.example',
    unverified: null,
  });
});

test('Google-Agent with no signature from a Google address is ip-verified', async () => {
  const request = new Request('https://www.mattpyle.com/about/', { headers: { 'User-Agent': GOOGLE_AGENT } });
  const [googleAddress] = botRanges.sources.find(({ family }) => family === 'google-agent').prefixes;
  const address = googleAddress.split('/')[0];
  const fetchImpl = documents({});
  assert.deepEqual(await identifyRequest(request, { address, fetchImpl, cache: createKeyCache() }), {
    family: 'google-agent',
    verification: 'ip-verified',
    signerHost: null,
    unverified: null,
  });
  assert.equal(fetchImpl.calls.length, 0, 'no signature, no fetch');
});

test('a plain browser gets no state and costs no fetch', async () => {
  const request = new Request('https://www.mattpyle.com/', { headers: { 'User-Agent': CHROME } });
  const fetchImpl = documents({});
  assert.deepEqual(await identifyRequest(request, { address: '198.51.100.7', fetchImpl, cache: createKeyCache() }), {
    family: 'browser',
    verification: '',
    signerHost: null,
    unverified: null,
  });
  assert.equal(fetchImpl.calls.length, 0);
});

test('every ChatGPT agent request is signed under chatgpt.com, and reads as chatgpt-agent with a Chrome user agent', async () => {
  const { privateJwk, publicJwk } = await throwawayKey();
  const request = await signedRequest({
    url: 'https://www.mattpyle.com/about/',
    privateJwk,
    agent: 'sig1="https://chatgpt.com"',
    ua: CHROME,
    now: FIXED_NOW,
  });
  const fetchImpl = documents({ [`https://chatgpt.com${DIRECTORY_PATH}`]: { keys: [publicJwk] } });
  assert.deepEqual(await identifyRequest(request, { cache: createKeyCache(), fetchImpl, now: FIXED_NOW }), {
    family: 'chatgpt-agent',
    verification: 'signed',
    signerHost: null,
    unverified: null,
  });
});

test('the decision table, row by row', () => {
  const stranger = { identifier: 'https://signer.example/.well-known/http-message-signatures-directory' };
  const google = { identifier: KNOWN_SIGNERS.find(({ family }) => family === 'google-agent').identifier };
  const cases = [
    [{ ua: CHROME, signer: google }, { family: 'google-agent', verification: 'signed' }],
    [{ ua: 'curl/8', signer: stranger }, { family: 'curl', verification: 'signed' }],
    [{ ua: CHROME, signer: stranger }, { family: 'browser', verification: 'signed' }],
    [{ ua: 'Googlebot/2.1', signer: stranger }, { family: 'googlebot', verification: 'self-reported' }],
    [{ ua: GOOGLE_AGENT, signer: stranger }, { family: 'google-agent', verification: 'self-reported' }],
    [{ ua: 'Googlebot/2.1', address: '66.249.66.1' }, { family: 'googlebot', verification: 'ip-verified' }],
    [{ ua: 'Googlebot/2.1', address: '203.0.113.9' }, { family: 'googlebot', verification: 'self-reported' }],
    [{ ua: 'GPTBot/1.2' }, { family: 'gptbot', verification: 'self-reported' }],
    [{ ua: 'curl/8' }, { family: 'curl', verification: 'self-reported' }],
    [{ ua: CHROME }, { family: 'browser', verification: '' }],
    [{ ua: null }, { family: 'none', verification: '' }],
    [{ ua: 'hello' }, { family: 'other', verification: '' }],
  ];
  for (const [observed, expected] of cases) {
    assert.deepEqual(classifyVerification(observed), expected, JSON.stringify(observed));
  }
});

test('the signer host is a stranger’s directory hostname, and nothing for a known signer', () => {
  for (const { identifier } of KNOWN_SIGNERS) assert.equal(signerHostFor({ identifier }), null, identifier);
  assert.equal(signerHostFor({ identifier: `https://signer.example${DIRECTORY_PATH}` }), 'signer.example');
  assert.equal(signerHostFor({ identifier: 'https://Agent.Example.NET/.well-known/signature-agent-card' }), 'agent.example.net');
  assert.equal(signerHostFor(null), null);
  assert.equal(signerHostFor({ identifier: 'not a url' }), null);
});

test('every known signer names a family the counter stores', () => {
  for (const { identifier, family } of KNOWN_SIGNERS) {
    assert.ok(isKnownFamily(family), family);
    assert.ok(identifier.startsWith('https://'), identifier);
  }
});

test('a key set is fetched once and then served from cache for the hour', async () => {
  const { privateJwk, publicJwk } = await throwawayKey();
  let clock = Date.parse('2026-10-17T12:00:00Z');
  const cache = createKeyCache({ now: () => clock });
  const fetchImpl = documents({ [`https://signer.example${DIRECTORY_PATH}`]: { keys: [publicJwk] } });
  const make = () =>
    signedRequest({ url: 'https://www.mattpyle.com/llms.txt', privateJwk, agent: 'sig1="https://signer.example"' });

  for (let i = 0; i < 5; i += 1) assert.ok(await verifyRequestSignature(await make(), { cache, fetchImpl }));
  assert.equal(fetchImpl.calls.length, 1);

  clock += DIRECTORY_TTL_MS + 1;
  assert.ok(await verifyRequestSignature(await make(), { cache, fetchImpl }));
  assert.equal(fetchImpl.calls.length, 2, 'refetched once the hour is up');
});

test('a failed refetch keeps the key set it already had', async () => {
  const { privateJwk, publicJwk } = await throwawayKey();
  let clock = Date.parse('2026-10-17T12:00:00Z');
  const cache = createKeyCache({ now: () => clock });
  let up = true;
  const fetchImpl = async () =>
    up
      ? new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 })
      : new Response('down', { status: 503 });
  const make = () =>
    signedRequest({ url: 'https://www.mattpyle.com/llms.txt', privateJwk, agent: 'sig1="https://signer.example"' });

  assert.ok(await verifyRequestSignature(await make(), { cache, fetchImpl }));
  up = false;
  clock += DIRECTORY_TTL_MS + 1;
  assert.ok(await verifyRequestSignature(await make(), { cache, fetchImpl }), 'still verifies through the outage');
});

test('a directory that will not answer is not asked again for five minutes', async () => {
  const { privateJwk } = await throwawayKey();
  let clock = Date.parse('2026-10-17T12:00:00Z');
  const cache = createKeyCache({ now: () => clock });
  const fetchImpl = documents({});
  const make = () =>
    signedRequest({ url: 'https://www.mattpyle.com/llms.txt', privateJwk, agent: 'sig1="https://dead.example"' });

  assert.equal(await verifyRequestSignature(await make(), { cache, fetchImpl }), null);
  assert.equal(await verifyRequestSignature(await make(), { cache, fetchImpl }), null);
  assert.equal(fetchImpl.calls.length, 1);
  clock += NEGATIVE_TTL_MS + 1;
  await verifyRequestSignature(await make(), { cache, fetchImpl });
  assert.equal(fetchImpl.calls.length, 2);
});

test('distinct directories are capped per hour, so a stranger cannot make it fetch at will', async () => {
  const { privateJwk } = await throwawayKey();
  const cache = createKeyCache();
  const fetchImpl = documents({});
  for (let i = 0; i < MAX_DIRECTORY_FETCHES_PER_HOUR + 10; i += 1) {
    const request = await signedRequest({
      url: 'https://www.mattpyle.com/llms.txt',
      privateJwk,
      agent: `sig1="https://signer-${i}.example"`,
    });
    await verifyRequestSignature(request, { cache, fetchImpl });
  }
  assert.equal(fetchImpl.calls.length, MAX_DIRECTORY_FETCHES_PER_HOUR);
});

test('a flood of unknown signers cannot stop a known signer key from being fetched', async () => {
  const { privateJwk, publicJwk } = await throwawayKey();
  const cache = createKeyCache();
  const known = `https://chatgpt.com${DIRECTORY_PATH}`;
  const fetchImpl = documents({ [known]: { keys: [publicJwk] } });
  for (let i = 0; i < MAX_DIRECTORY_FETCHES_PER_HOUR + 10; i += 1) {
    const request = await signedRequest({
      url: 'https://www.mattpyle.com/llms.txt',
      privateJwk,
      agent: `sig1="https://signer-${i}.example"`,
    });
    await verifyRequestSignature(request, { cache, fetchImpl });
  }
  assert.equal(fetchImpl.calls.length, MAX_DIRECTORY_FETCHES_PER_HOUR);
  const request = await signedRequest({
    url: 'https://www.mattpyle.com/llms.txt',
    privateJwk,
    agent: 'sig1="https://chatgpt.com"',
  });
  assert.ok(await verifyRequestSignature(request, { cache, fetchImpl }));
  assert.equal(fetchImpl.calls.at(-1).url, known);
});

test('known and unknown fetches together stay within two budgets', async () => {
  const { privateJwk } = await throwawayKey();
  let clock = Date.parse('2026-10-17T12:00:00Z');
  const cache = createKeyCache({ now: () => clock });
  const fetchImpl = documents({});
  const known = `https://chatgpt.com${DIRECTORY_PATH}`;
  for (let i = 0; i < MAX_DIRECTORY_FETCHES_PER_HOUR * 3; i += 1) {
    for (const agent of [`sig1="https://signer-${i}.example"`, 'sig1="https://chatgpt.com"']) {
      const request = await signedRequest({ url: 'https://www.mattpyle.com/llms.txt', privateJwk, agent });
      await verifyRequestSignature(request, { cache, fetchImpl });
    }
    clock += 1000;
  }
  const knownCalls = fetchImpl.calls.filter((call) => call.url === known).length;
  assert.equal(fetchImpl.calls.length - knownCalls, MAX_DIRECTORY_FETCHES_PER_HOUR);
  assert.ok(knownCalls >= 1 && knownCalls <= MAX_DIRECTORY_FETCHES_PER_HOUR);
  assert.ok(fetchImpl.calls.length <= 2 * MAX_DIRECTORY_FETCHES_PER_HOUR);
});

test('a redirect, an oversized body and a non-200 are all discovery failures', async () => {
  const { privateJwk, publicJwk } = await throwawayKey();
  const url = `https://signer.example${DIRECTORY_PATH}`;
  const make = () =>
    signedRequest({ url: 'https://www.mattpyle.com/llms.txt', privateJwk, agent: 'sig1="https://signer.example"' });
  const answers = [
    new Response(null, { status: 302, headers: { Location: 'https://elsewhere.example/keys' } }),
    new Response(JSON.stringify({ keys: [publicJwk], pad: 'x'.repeat(70 * 1024) }), { status: 200 }),
    new Response(JSON.stringify({ keys: [publicJwk] }), { status: 203 }),
  ];
  for (const answer of answers) {
    const fetchImpl = documents({ [url]: answer });
    assert.equal(await verifyRequestSignature(await make(), { cache: createKeyCache(), fetchImpl }), null, String(answer.status));
  }
});

test('only an https URL on a public host name is ever fetched', () => {
  for (const ok of ['https://signer.example', 'https://agent.bot.goog/', 'https://a.example/card']) {
    assert.ok(fetchableUrl(ok), ok);
  }
  for (const refused of [
    'http://signer.example',
    'https://127.0.0.1',
    'https://[::1]/',
    'https://localhost',
    'https://printer.local',
    'https://db.internal',
    'https://signer.example:8443',
    'https://user:pass@signer.example',
    'https://intranet',
    'not a url',
  ]) {
    assert.equal(fetchableUrl(refused), null, refused);
  }
});

test('a parameterless member resolves from its own text: a bare origin to the directory, anything else as sent', () => {
  assert.deepEqual(resolveMember('https://signer.example'), {
    fetchUrl: `https://signer.example${DIRECTORY_PATH}`,
    identifier: `https://signer.example${DIRECTORY_PATH}`,
  });
  assert.deepEqual(resolveMember('https://signer.example/'), resolveMember('https://signer.example'));
  assert.deepEqual(resolveMember('https://signer.example/keys?v=2'), {
    fetchUrl: 'https://signer.example/keys?v=2',
    identifier: 'https://signer.example/keys',
  });
  assert.deepEqual(resolveMember(`https://signer.example${DIRECTORY_PATH}`), resolveMember('https://signer.example'));
  assert.equal(resolveMember('http://signer.example'), null);
  assert.equal(resolveMember(undefined), null);
});

test('the installed library reports no type for a parameterless member, and the verifier needs none', async () => {
  const { privateJwk, publicJwk } = await throwawayKey();
  for (const agent of ['sig1="https://signer.example"', '"https://signer.example"', 'sig1="https://signer.example/jwks.json"']) {
    for (const entry of parseSignatureAgentHeader(agent).entries) assert.equal(entry.type, undefined, agent);
    const request = await signedRequest({ url: 'https://www.mattpyle.com/llms.txt', privateJwk, agent, now: FIXED_NOW });
    const fetchImpl = documents({
      [`https://signer.example${DIRECTORY_PATH}`]: { keys: [publicJwk] },
      'https://signer.example/jwks.json': { keys: [publicJwk] },
    });
    assert.notEqual(await verifyRequestSignature(request, { cache: createKeyCache(), fetchImpl, now: FIXED_NOW }), null, agent);
  }
});

test('identifyRequest never rejects, whatever the headers hold', async () => {
  const garbage = new Request('https://www.mattpyle.com/', {
    headers: { 'User-Agent': 'curl/8', 'Signature-Agent': '((((', 'Signature-Input': 'x', Signature: 'y' },
  });
  assert.deepEqual(await identifyRequest(garbage, { fetchImpl: documents({}), cache: createKeyCache() }), {
    family: 'curl',
    verification: 'self-reported',
    signerHost: null,
    unverified: { form: 'unparsed', host: null, knownSigner: false },
  });
});

test('signature labels are read at the top level only', () => {
  assert.deepEqual(signatureLabels('a=("@authority");keyid="k,=x", b=("@path");tag="t"'), ['a', 'b']);
  assert.deepEqual(signatureLabels(null), []);
});

test('addresses parse in both families, and garbage does not', () => {
  assert.deepEqual(parseAddress('66.249.66.1'), { v6: false, value: 0x42f94201n });
  assert.deepEqual(parseAddress('::ffff:66.249.66.1'), { v6: false, value: 0x42f94201n });
  assert.equal(parseAddress('2001:4860:4801:4004::1').v6, true);
  for (const bad of ['', '300.1.1.1', '1.2.3', 'gggg::', '1::2::3', 'hello', null]) {
    assert.equal(parseAddress(bad), null, String(bad));
  }
});

test('an address is in a family range or it is not, in both IP versions', () => {
  assert.equal(inPublishedRange('googlebot', '66.249.66.1'), true);
  assert.equal(inPublishedRange('googlebot', '8.8.8.8'), false);
  assert.equal(inPublishedRange('google-agent', '2001:4860:4801:4004::1'), true);
  assert.equal(inPublishedRange('curl', '66.249.66.1'), false, 'a family with no ranges is never in one');
  assert.equal(inPublishedRange('googlebot', 'nonsense'), false);
});

test('the committed ranges carry their fetch date and only name families the counter stores', () => {
  assert.match(botRanges.fetched, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(botRanges.sources.length === SOURCES.length);
  for (const { family, url, prefixes } of botRanges.sources) {
    assert.ok(isKnownFamily(family), family);
    assert.ok(SOURCES.some((source) => source.family === family && source.url === url), url);
    assert.ok(prefixes.length > 0, url);
  }
  assert.deepEqual(new Set(rangeFamilies()), new Set(SOURCES.map(({ family }) => family)));
});

test('the refresh normaliser keeps CIDRs and refuses a list without them', () => {
  assert.deepEqual(
    normaliseRangeList({
      creationTime: '2026-10-16T00:00:00',
      prefixes: [{ ipv4Prefix: '66.249.64.0/27' }, { ipv6Prefix: '2001:4860:4801:10::/64' }, { ipv4Prefix: 'junk' }],
    }),
    { creationTime: '2026-10-16T00:00:00', prefixes: ['2001:4860:4801:10::/64', '66.249.64.0/27'] }
  );
  assert.throws(() => normaliseRangeList({ prefixes: [] }));
  assert.throws(() => normaliseRangeList('nope'));
});

test('/llms.txt carries the Accept-Signature this module defines', () => {
  const rule = vercelConfig.headers.find(({ source }) => source === '/llms.txt');
  assert.ok(rule, 'vercel.json has a /llms.txt header rule');
  const header = rule.headers.find(({ key }) => key === 'Accept-Signature');
  assert.equal(header?.value, ACCEPT_SIGNATURE);
  assert.match(ACCEPT_SIGNATURE, /"@authority"/);
  assert.match(ACCEPT_SIGNATURE, /"signature-agent";key="sig1"/);
  assert.match(ACCEPT_SIGNATURE, /tag="web-bot-auth"/);
});

test('the committed ranges module is exactly what the refresh script writes', () => {
  const committed = readFileSync(new URL('../src/data/bot-ranges.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(committed, renderRangesModule(BOT_RANGES));
});

test('nothing the middleware imports uses an import attribute', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const modules = modulesReachedFrom(join(root, 'middleware.ts'), root);
  assert.ok(modules.has('src/data/bot-ranges.mjs'));
  for (const [file, source] of modules) {
    assert.deepEqual(importAttributesIn(source), [], file);
  }
});

test('the import attribute check finds a static, a re-exported and a dynamic attribute', () => {
  assert.equal(importAttributesIn("import data from './data.json' with { type: 'json' };").length, 1);
  assert.equal(importAttributesIn("export { default } from './data.json' with { type: 'json' };").length, 1);
  assert.equal(importAttributesIn("const data = await import('./data.json', { with: { type: 'json' } });").length, 1);
  assert.deepEqual(importAttributesIn("import data from './data.mjs';\nconst x = await import('./y.mjs');"), []);
});

test('a key set keeps the keys it can use and skips the one it cannot', async () => {
  const { publicJwk } = await throwawayKey();
  const verifiers = await verifiersFromKeySet({ keys: [{ kty: 'OKP', crv: 'Ed25519', x: 42 }, publicJwk] });
  assert.equal(verifiers?.length, 1);
});

test('a request with two signatures verifies on the second when the first names an unpublished key', async () => {
  const url = 'https://www.mattpyle.com/llms.txt';
  const agent = 'first="https://signer.example", second="https://signer.example"';
  const unpublished = await throwawayKey();
  const published = await throwawayKey();
  const first = await signedRequest({ url, privateJwk: unpublished.privateJwk, agent, label: 'first' });
  const second = await signedRequest({ url, privateJwk: published.privateJwk, agent, label: 'second' });
  const request = new Request(url, {
    headers: {
      'User-Agent': 'curl/8.7.1',
      'Signature-Agent': agent,
      'Signature-Input': `${first.headers.get('Signature-Input')}, ${second.headers.get('Signature-Input')}`,
      Signature: `${first.headers.get('Signature')}, ${second.headers.get('Signature')}`,
    },
  });
  const fetchImpl = documents({ [`https://signer.example${DIRECTORY_PATH}`]: { keys: [published.publicJwk] } });

  assert.deepEqual(await identifyRequest(request, { cache: createKeyCache(), fetchImpl }), {
    family: 'curl',
    verification: 'signed',
    signerHost: 'signer.example',
    unverified: null,
  });
});

const PAGE = 'https://www.mattpyle.com/llms.txt';
const STEWARD_DIRECTORY = `https://www.mattpyle.com${DIRECTORY_PATH}`;
const STEWARD_CARD = 'https://www.mattpyle.com/.well-known/signature-agent-card';

test('a -01 member naming the JWK Set itself reads as that known signer', async () => {
  const { privateJwk, publicJwk } = await throwawayKey();
  const request = await signedRequest({ url: PAGE, privateJwk, agent: `sig1="${STEWARD_DIRECTORY}"` });
  const fetchImpl = documents({ [STEWARD_DIRECTORY]: { keys: [publicJwk] } });

  assert.deepEqual(await identifyRequest(request, { cache: createKeyCache(), fetchImpl }), {
    family: 'steward-audit',
    verification: 'signed',
    signerHost: null,
    unverified: null,
  });
  assert.deepEqual(fetchImpl.calls.map((call) => call.url), [STEWARD_DIRECTORY]);
  assert.equal(fetchImpl.calls[0].init.headers.Accept, 'application/http-message-signatures-directory+json');
  assert.equal(fetchImpl.calls[0].init.redirect, 'manual');
});

test('a JWK Set URL is fetched as sent, and identified without its query', async () => {
  const { privateJwk, publicJwk } = await throwawayKey();
  const sent = 'https://signer.example/jwks.json?v=2';
  const request = await signedRequest({ url: PAGE, privateJwk, agent: `sig1="${sent}"` });
  const fetchImpl = documents({ [sent]: { keys: [publicJwk] } });

  assert.deepEqual(await verifyRequestSignature(request, { cache: createKeyCache(), fetchImpl }), {
    identifier: 'https://signer.example/jwks.json',
  });
  assert.equal(fetchImpl.calls[0].init.headers.Accept, 'application/jwk-set+json, application/json');
});

for (const { name, agent, label, origin, family } of [
  { name: 'Google-Agent', agent: 'g="https://agent.bot.goog"', label: 'g', origin: 'https://agent.bot.goog', family: 'google-agent' },
  { name: 'ChatGPT agent', agent: '"https://chatgpt.com"', label: 'sig1', origin: 'https://chatgpt.com', family: 'chatgpt-agent' },
]) {
  test(`the bare origin ${name} sends, ${agent}, reads the well-known directory`, async () => {
    const { privateJwk, publicJwk } = await throwawayKey();
    const request = await signedRequest({ url: PAGE, privateJwk, agent, label, ua: CHROME, now: FIXED_NOW });
    const fetchImpl = documents({ [`${origin}${DIRECTORY_PATH}`]: { keys: [publicJwk] } });

    assert.deepEqual(await identifyRequest(request, { cache: createKeyCache(), fetchImpl, now: FIXED_NOW }), {
      family,
      verification: 'signed',
      signerHost: null,
      unverified: null,
    });
    assert.deepEqual(fetchImpl.calls.map((call) => call.url), [`${origin}${DIRECTORY_PATH}`]);
  });
}

test('a member with any other parameter is ignored, though its signature is good', async () => {
  const { privateJwk, publicJwk } = await throwawayKey();
  const origin = 'https://signer.example';
  const keys = {
    [`${origin}${DIRECTORY_PATH}`]: { keys: [publicJwk] },
    [`${origin}/jwks.json`]: { keys: [publicJwk] },
  };

  const sign = (agent) =>
    signedWithAnyAgent({ url: PAGE, privateJwk, agent, memberValue: agent.replace(/^sig1=/, ''), now: FIXED_NOW });
  assert.deepEqual(
    await identifyRequest(await sign(`sig1="${origin}"`), { cache: createKeyCache(), fetchImpl: documents(keys), now: FIXED_NOW }),
    { family: 'curl', verification: 'signed', signerHost: 'signer.example', unverified: null },
    'the same signer, with no parameter'
  );

  for (const [agent, form, host] of [
    [`sig1="${origin}";foo=1`, 'member-other', 'signer.example'],
    [`sig1="${origin}";type=directory`, 'member-directory', 'signer.example'],
    [`sig1="${origin}/jwks.json";type=jwks_uri`, 'member-jwks-uri', 'signer.example'],
    [`sig1="${origin}";type=cimd`, 'member-cimd', 'signer.example'],
    [`sig1="${origin}";type=cimd;foo=1`, 'member-other', 'signer.example'],
    [`"${origin}";foo=1`, 'unparsed', null],
  ]) {
    const request = await sign(agent);
    const fetchImpl = documents(keys);
    assert.deepEqual(
      await identifyRequest(request, { cache: createKeyCache(), fetchImpl, now: FIXED_NOW }),
      { family: 'curl', verification: 'self-reported', signerHost: null, unverified: { form, host, knownSigner: false } },
      agent
    );
    assert.equal(fetchImpl.calls.length, 0, agent);
  }
});

test('an ignored member does not stop a good member beside it', async () => {
  const { privateJwk, publicJwk } = await throwawayKey();
  for (const ignored of ['other="https://other.example";type=other', 'other="http://other.example"', 'other=?1']) {
    const signed = await signedRequest({ url: PAGE, privateJwk, agent: 'sig1="https://signer.example"' });
    const headers = new Headers(signed.headers);
    headers.set('Signature-Agent', `${ignored}, sig1="https://signer.example"`);
    const request = new Request(signed.url, { headers });
    const fetchImpl = documents({ [`https://signer.example${DIRECTORY_PATH}`]: { keys: [publicJwk] } });
    assert.deepEqual(
      await verifyRequestSignature(request, { cache: createKeyCache(), fetchImpl }),
      { identifier: `https://signer.example${DIRECTORY_PATH}` },
      ignored
    );
  }
});

test('a parameterless member resolves the same, whatever type the library reports for it', async () => {
  const { publicJwk } = await throwawayKey();
  for (const uri of ['https://signer.example', 'https://signer.example/jwks.json']) {
    const answers = [];
    for (const type of [undefined, 'directory', 'jwks_uri']) {
      const fetchImpl = documents({
        [`https://signer.example${DIRECTORY_PATH}`]: { keys: [publicJwk] },
        'https://signer.example/jwks.json': { keys: [publicJwk] },
      });
      const found = await verifiersForMember({ uri, type }, { cache: createKeyCache(), fetchImpl });
      answers.push({ identifier: found?.identifier, keys: found?.verifiers?.length, fetched: fetchImpl.calls.map((call) => call.url) });
    }
    assert.equal(answers[0].keys, 1, uri);
    assert.deepEqual(answers[1], answers[0], `${uri} as directory`);
    assert.deepEqual(answers[2], answers[0], `${uri} as jwks_uri`);
  }
});

test('a type=cimd member that reached the resolver is read as a JWK Set at the card URL, and fails closed', async () => {
  const { publicJwk } = await throwawayKey();
  const fetchImpl = documents({
    [STEWARD_CARD]: { body: { client_id: STEWARD_CARD, jwks: { keys: [publicJwk] }, jwks_uri: STEWARD_DIRECTORY }, type: 'application/json' },
    [STEWARD_DIRECTORY]: { keys: [publicJwk] },
  });
  assert.deepEqual(await verifiersForMember({ uri: STEWARD_CARD, type: 'cimd' }, { cache: createKeyCache(), fetchImpl }), {
    identifier: STEWARD_CARD,
    verifiers: null,
  });
  assert.deepEqual(fetchImpl.calls.map((call) => [call.url, call.init.headers.Accept]), [
    [STEWARD_CARD, 'application/jwk-set+json, application/json'],
  ]);
});

test('the one departure from draft -01 left is the bare origin; type=cimd is ignored like any parameter', async () => {
  assert.equal(keyDirectoryForBareOrigin(new URL('https://signer.example')), `https://signer.example${DIRECTORY_PATH}`);
  assert.equal(keyDirectoryForBareOrigin(new URL('https://signer.example/jwks.json')), null);
  assert.equal(usableSignatureAgent(`sig1="${STEWARD_CARD}";type=cimd`), null);

  const { privateJwk, publicJwk } = await throwawayKey();
  const request = await signedRequest({ url: PAGE, privateJwk, agent: `sig1="${STEWARD_CARD}";type=cimd`, now: FIXED_NOW });
  const fetchImpl = documents({
    [STEWARD_CARD]: { body: { client_id: STEWARD_CARD, jwks: { keys: [publicJwk] } }, type: 'application/json' },
    [STEWARD_DIRECTORY]: { keys: [publicJwk] },
  });
  assert.deepEqual(await identifyRequest(request, { cache: createKeyCache(), fetchImpl, now: FIXED_NOW }), {
    family: 'curl',
    verification: 'self-reported',
    signerHost: null,
    unverified: { form: 'member-cimd', host: 'www.mattpyle.com', knownSigner: true },
  });
  assert.equal(fetchImpl.calls.length, 0);
});

test('the card URL names no signer, and the site stays a known host through its directory', async () => {
  assert.equal(KNOWN_SIGNERS.some(({ identifier }) => identifier === STEWARD_CARD), false);
  const { privateJwk, publicJwk } = await throwawayKey();
  const request = await signedRequest({ url: PAGE, privateJwk, agent: `sig1="${STEWARD_CARD}"`, now: FIXED_NOW });
  const fetchImpl = documents({ [STEWARD_CARD]: { body: { client_id: STEWARD_CARD, jwks: { keys: [publicJwk] } }, type: 'application/json' } });
  assert.deepEqual(await identifyRequest(request, { cache: createKeyCache(), fetchImpl, now: FIXED_NOW }), {
    family: 'curl',
    verification: 'self-reported',
    signerHost: null,
    unverified: { form: 'member', host: 'www.mattpyle.com', knownSigner: true },
  });
});

async function rsaKey() {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-PSS', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-512' },
    true,
    ['sign', 'verify']
  );
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const { kty, n, e, alg } = await crypto.subtle.exportKey('jwk', pair.publicKey);
  return { privateJwk, publicJwk: { kty, n, e, alg } };
}

async function twoSignatures(agent, firstKey, secondKey) {
  const first = await signedRequest({ url: PAGE, privateJwk: firstKey.privateJwk, agent, label: 'first', now: FIXED_NOW });
  const second = await signedRequest({ url: PAGE, privateJwk: secondKey.privateJwk, agent, label: 'second', now: FIXED_NOW });
  return new Request(PAGE, {
    headers: {
      'User-Agent': 'curl/8.7.1',
      'Signature-Agent': agent,
      'Signature-Input': `${first.headers.get('Signature-Input')}, ${second.headers.get('Signature-Input')}`,
      Signature: `${first.headers.get('Signature')}, ${second.headers.get('Signature')}`,
    },
  });
}

test('with two algorithms, the library falls back past the preferred signature when its key is unpublished', async () => {
  const agent = 'first="https://signer.example", second="https://signer.example"';
  const unpublished = await throwawayKey();
  const published = await rsaKey();
  const request = await twoSignatures(agent, unpublished, published);
  const fetchImpl = documents({ [`https://signer.example${DIRECTORY_PATH}`]: { keys: [published.publicJwk] } });

  assert.deepEqual(await verifyRequestSignature(request, { cache: createKeyCache(), fetchImpl, now: FIXED_NOW }), {
    identifier: `https://signer.example${DIRECTORY_PATH}`,
  });
});

test('a key the library is told is unknown never reads as a pass, alone or beside another unknown one', async () => {
  const agent = 'first="https://signer.example", second="https://signer.example"';
  const fetchImpl = () => documents({ [`https://signer.example${DIRECTORY_PATH}`]: { keys: [RFC_TEST_KEY_STAND_IN] } });

  const only = await throwawayKey();
  const alone = await signedRequest({ url: PAGE, privateJwk: only.privateJwk, agent: 'sig1="https://signer.example"', now: FIXED_NOW });
  assert.deepEqual(await identifyRequest(alone, { cache: createKeyCache(), fetchImpl: fetchImpl(), now: FIXED_NOW }), {
    family: 'curl',
    verification: 'self-reported',
    signerHost: null,
    unverified: { form: 'member', host: 'signer.example', knownSigner: false },
  });

  const both = await twoSignatures(agent, await throwawayKey(), await rsaKey());
  assert.equal(await verifyRequestSignature(both, { cache: createKeyCache(), fetchImpl: fetchImpl(), now: FIXED_NOW }), null);
});

const SIGNER_DIRECTORY = `https://signer.example${DIRECTORY_PATH}`;

async function linesWhileIdentifying(t, request, keys) {
  const log = t.mock.method(console, 'log', () => {});
  await identifyRequest(request, {
    cache: createKeyCache(),
    fetchImpl: documents(keys),
    now: FIXED_NOW,
    address: '203.0.113.9',
  });
  log.mock.restore();
  return log.mock.calls.map((call) => call.arguments.join(' '));
}

for (const { form, agent } of [
  { form: 'member', agent: 'sig1="https://signer.example"' },
  { form: 'string', agent: '"https://signer.example"' },
]) {
  test(`a verified unnamed signer sending a ${form} leaves one line with its host and form`, async (t) => {
    const { privateJwk, publicJwk } = await throwawayKey();
    const request = await signedRequest({ url: PAGE, privateJwk, agent, now: FIXED_NOW });

    assert.deepEqual(await linesWhileIdentifying(t, request, { [SIGNER_DIRECTORY]: { keys: [publicJwk] } }), [
      `[signer-form] host="signer.example" form="${form}" offered="${form}"`,
    ]);
  });
}

test('a first member that could not verify is logged as offered, apart from the verified form', async (t) => {
  const { privateJwk, publicJwk } = await throwawayKey();
  const signed = await signedRequest({ url: PAGE, privateJwk, agent: 'sig1="https://signer.example"', now: FIXED_NOW });
  const headers = new Headers(signed.headers);
  headers.set('Signature-Agent', 'other="https://other.example";type=directory, sig1="https://signer.example"');

  assert.deepEqual(
    await linesWhileIdentifying(t, new Request(signed.url, { headers }), { [SIGNER_DIRECTORY]: { keys: [publicJwk] } }),
    ['[signer-form] host="signer.example" form="member" offered="member-directory"']
  );
});

test('a named signer, a failed signature and an unsigned request leave no signer form line', async (t) => {
  const { privateJwk, publicJwk } = await throwawayKey();
  const other = await throwawayKey();
  const keys = { [STEWARD_DIRECTORY]: { keys: [publicJwk] }, [SIGNER_DIRECTORY]: { keys: [other.publicJwk] } };
  const named = await signedRequest({ url: PAGE, privateJwk, agent: `sig1="${STEWARD_DIRECTORY}"`, now: FIXED_NOW });
  const failed = await signedRequest({ url: PAGE, privateJwk, agent: 'sig1="https://signer.example"', now: FIXED_NOW });

  for (const request of [named, failed, new Request(PAGE)]) {
    assert.deepEqual(await linesWhileIdentifying(t, request, keys), []);
  }
});
