import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { verifierFromJWK } from 'web-bot-auth/crypto';
import { readSignedResource } from '../agents/steward/src/lib/agent-audit/signed-resource.ts';
import {
  SIGNATURE_AGENT_URL,
  generateSigningKey,
  jwkThumbprint,
  signerFromJwk,
  signingFetch,
  withSignature,
} from '../agents/steward/src/lib/agent-audit/request-signing.ts';
import {
  KNOWN_SIGNERS,
  classifyVerification,
  createKeyCache,
  verifyRequestSignature,
} from '../src/lib/web-bot-auth.mjs';
import {
  DIRECTORY_MEDIA_TYPE,
  DIRECTORY_PATH,
  SIGNATURE_AGENT_CARD_PATH,
  STEWARD_AGENT_TOKEN,
  STEWARD_USER_AGENT,
  buildDirectory,
  buildSignatureAgentCard,
} from '../src/lib/steward-identity.mjs';
import { WELL_KNOWN_SURFACE_PATHS } from '../src/lib/agent-surfaces.mjs';
import { PRODUCTION_ORIGIN as SITE_ORIGIN } from '../src/data/site-origin.mjs';

const read = (relative) =>
  readFileSync(fileURLToPath(new URL(`../${relative}`, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');

const vercelConfig = JSON.parse(read('vercel.json'));
const committedKeys = JSON.parse(read('src/data/steward-signing-keys.json'));

const SIGNED_AT = new Date('2026-12-12T12:00:00Z');

const stewardFetch = (fetchImpl, signer) => signingFetch(fetchImpl, signer, STEWARD_USER_AGENT, 5);
const CARD_URL = `${SITE_ORIGIN}${SIGNATURE_AGENT_CARD_PATH}`;
const DIRECTORY_URL = `${SITE_ORIGIN}${DIRECTORY_PATH}`;

function received(url, method, headers) {
  return new Request(url, { method, headers: { 'user-agent': STEWARD_USER_AGENT, ...headers } });
}

function siteDocuments(publicJwk) {
  const directory = buildDirectory([publicJwk]);
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url) === DIRECTORY_URL) return new Response(JSON.stringify(directory), { status: 200 });
    return new Response('not found', { status: 404 });
  };
  return { fetchImpl, calls };
}

test("a Steward signature verifies through the site's key directory alone, as steward-audit", async () => {
  const { privateJwk, publicJwk } = generateSigningKey();
  const url = new URL('https://www.mattpyle.com/llms.txt');
  const request = received(url.href, 'GET', signerFromJwk(privateJwk).headersFor(url, 'GET', SIGNED_AT));
  const { fetchImpl, calls } = siteDocuments(publicJwk);

  const signer = await verifyRequestSignature(request, { cache: createKeyCache(), fetchImpl, now: SIGNED_AT });
  assert.deepEqual(signer, { identifier: DIRECTORY_URL });
  assert.deepEqual(calls, [DIRECTORY_URL]);
  assert.deepEqual(classifyVerification({ ua: STEWARD_USER_AGENT, signer }), {
    family: 'steward-audit',
    verification: 'signed',
  });
});

test('a Steward signature covers method, authority and path, so it does not transfer', async () => {
  const { privateJwk, publicJwk } = generateSigningKey();
  const url = new URL('https://example.com/llms.txt');
  const headers = signerFromJwk(privateJwk).headersFor(url, 'GET', SIGNED_AT);
  const verifiersFor = async () => [await verifierFromJWK(publicJwk)];

  assert.ok(await verifyRequestSignature(received(url.href, 'GET', headers), { verifiersFor, now: SIGNED_AT }));
  for (const [moved, method] of [
    ['https://example.com/agents.md', 'GET'],
    ['https://other.example/llms.txt', 'GET'],
    ['https://example.com/llms.txt', 'HEAD'],
  ]) {
    assert.equal(await verifyRequestSignature(received(moved, method, headers), { verifiersFor, now: SIGNED_AT }), null, `${method} ${moved}`);
  }
});

function recordingSite(routes) {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push(new Request(String(url), { method: init.method, headers: init.headers }));
    const route = routes[new URL(String(url)).pathname] ?? { status: 200 };
    return new Response(route.body ?? '', { status: route.status, headers: route.headers ?? {} });
  };
  return { fetchImpl, sent };
}

test("each request of Steward's signed fetch verifies on the site, a redirect hop included", async () => {
  const { privateJwk, publicJwk } = generateSigningKey();
  const signer = signerFromJwk(privateJwk);
  const verifiersFor = async () => [await verifierFromJWK(publicJwk)];
  const { fetchImpl, sent } = recordingSite({
    '/writing': { status: 308, headers: { location: '/writing/' } },
    '/writing/': { status: 200, body: 'page' },
  });

  const res = await stewardFetch(fetchImpl, signer)('https://www.mattpyle.com/writing', { headers: { accept: 'text/html' } });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'page');
  assert.deepEqual(sent.map((request) => new URL(request.url).pathname), ['/writing', '/writing/']);
  for (const request of sent) {
    assert.equal(request.headers.get('user-agent'), STEWARD_USER_AGENT);
    assert.equal(request.headers.get('accept'), 'text/html');
    assert.ok(await verifyRequestSignature(request, { verifiersFor }), request.url);
  }
});

test("Steward's signed fetch sends its user agent and no signature when the worker holds no key", async () => {
  const { fetchImpl, sent } = recordingSite({});
  await stewardFetch(fetchImpl, null)('https://www.mattpyle.com/sitemap-index.xml');
  assert.equal(sent[0].headers.get('user-agent'), STEWARD_USER_AGENT);
  for (const name of ['signature', 'signature-input', 'signature-agent']) assert.equal(sent[0].headers.has(name), false, name);
});

test("each request a Chrome handler signs verifies on its own path, with its own nonce", async () => {
  const { privateJwk, publicJwk } = generateSigningKey();
  const signer = signerFromJwk(privateJwk);
  const verifiersFor = async () => [await verifierFromJWK(publicJwk)];
  const seen = new Set();

  for (const path of ['/writing/', '/_astro/page.css', '/fonts/inter.woff2', '/favicon-512x512.png', '/writing/']) {
    const url = new URL(`https://www.mattpyle.com${path}`);
    const headers = withSignature([{ name: 'User-Agent', value: STEWARD_USER_AGENT }], signer, url, 'GET');
    const request = new Request(url, { headers: headers.map(({ name, value }) => [name, value]) });
    assert.ok(await verifyRequestSignature(request, { verifiersFor }), path);
    const nonce = headers.find(({ name }) => name === 'signature-input').value.match(/nonce="([^"]+)"/)[1];
    assert.equal(seen.has(nonce), false, `${path} reused a nonce`);
    seen.add(nonce);
    const elsewhere = new Request(`https://other.example${path}`, { headers: headers.map(({ name, value }) => [name, value]) });
    assert.equal(await verifyRequestSignature(elsewhere, { verifiersFor }), null, `${path} on another host`);
  }
});

test("the Chrome probe's paused request verifies on the site with a fresh signature, an earlier hop's dropped", async () => {
  const { privateJwk, publicJwk } = generateSigningKey();
  const signer = signerFromJwk(privateJwk);
  const verifiersFor = async () => [await verifierFromJWK(publicJwk)];
  const first = new URL('https://www.mattpyle.com/old.css');
  const next = new URL('https://www.mattpyle.com/new.css');
  const paused = [
    { name: 'User-Agent', value: STEWARD_USER_AGENT },
    ...Object.entries(signer.headersFor(first, 'GET', SIGNED_AT)).map(([name, value]) => ({ name, value })),
  ];

  const headers = withSignature(paused, signer, next, 'GET');
  assert.equal(headers.filter(({ name }) => name.toLowerCase() === 'signature').length, 1);
  const request = new Request(next, { headers: headers.map(({ name, value }) => [name, value]) });
  assert.ok(await verifyRequestSignature(request, { verifiersFor }));
  assert.equal(await verifyRequestSignature(new Request(next, { headers: paused.map(({ name, value }) => [name, value]) }), { verifiersFor, now: SIGNED_AT }), null);
});

test("a resource Lighthouse's Fetcher reads verifies on the site, and a redirect off the site is not followed or signed", async () => {
  const { privateJwk, publicJwk } = generateSigningKey();
  const verifiersFor = async () => [await verifierFromJWK(publicJwk)];
  const sent = [];
  const fetchImpl = async (input, init) => {
    const request = new Request(input, init);
    sent.push(request);
    if (new URL(request.url).pathname === '/robots.txt') return new Response('User-agent: *', { status: 200, headers: { 'Content-Type': 'text/plain' } });
    return new Response(null, { status: 302, headers: { location: 'https://other.example/elsewhere' } });
  };
  const signed = signingFetch(fetchImpl, signerFromJwk(privateJwk), STEWARD_USER_AGENT, 5);

  const robots = await readSignedResource(signed, 'https://www.mattpyle.com/robots.txt', { origin: 'https://www.mattpyle.com' });
  assert.deepEqual(robots, { status: 200, content: 'User-agent: *', headers: { 'content-type': 'text/plain' } });
  assert.ok(await verifyRequestSignature(sent[0], { verifiersFor }), 'the read verifies');

  const moved = await readSignedResource(signed, 'https://www.mattpyle.com/llms.txt', { origin: 'https://www.mattpyle.com' });
  assert.equal(moved, null, 'a redirect off the site is left to the caller');
  assert.deepEqual(sent.map((request) => new URL(request.url).host), ['www.mattpyle.com', 'www.mattpyle.com']);
});

test('the two thumbprint implementations agree', async () => {
  const { publicJwk } = generateSigningKey();
  assert.equal(jwkThumbprint(publicJwk.x), (await verifierFromJWK(publicJwk)).keyid);
});

test('the URL every signature names is the key directory', () => {
  assert.equal(SIGNATURE_AGENT_URL, DIRECTORY_URL);
});

test('the card names its own URL and the key directory', () => {
  const card = buildSignatureAgentCard(SITE_ORIGIN);
  assert.equal(card.client_id, CARD_URL);
  assert.equal(card.jwks_uri, DIRECTORY_URL);
  assert.equal('jwks' in card, false, 'a card carries jwks or jwks_uri, never both');
  assert.equal(card.web_bot_auth['rfc9309-product-token'], STEWARD_AGENT_TOKEN);
  assert.equal(card.web_bot_auth.trigger, 'fetcher');
  assert.equal(card.web_bot_auth['rfc9309-compliance'], true);
});

test("the site counts the key directory alone as Steward's, and nobody else's", () => {
  const signers = KNOWN_SIGNERS.filter(({ family }) => family === 'steward-audit').map(({ identifier }) => identifier);
  assert.deepEqual(signers, [DIRECTORY_URL]);
});

test("the card's User-Agent is the auditor's, character for character", () => {
  const safeFetch = read('agents/steward/src/lib/agent-audit/safe-fetch.ts');
  const version = safeFetch.match(/export const AUDIT_VERSION = '([^']+)'/)?.[1];
  const template = safeFetch.match(/export const AUDIT_USER_AGENT = `([^`]+)`/)?.[1];
  assert.ok(version && template);
  assert.equal(STEWARD_USER_AGENT, template.replace('${AUDIT_VERSION}', version));
  assert.equal(buildSignatureAgentCard(SITE_ORIGIN).web_bot_auth['expected-user-agent'], STEWARD_USER_AGENT);
});

test('the committed keys are public, and each kid is its thumbprint', () => {
  assert.ok(committedKeys.keys.length > 0, 'found no committed key');
  for (const key of committedKeys.keys) {
    for (const name of Object.keys(key)) assert.ok(['crv', 'kid', 'kty', 'use', 'x'].includes(name), name);
    assert.equal(key.kty, 'OKP');
    assert.equal(key.crv, 'Ed25519');
    assert.equal(key.kid, jwkThumbprint(key.x));
  }
  const { publicJwk } = generateSigningKey();
  assert.deepEqual(buildDirectory([publicJwk]), { keys: [{ ...publicJwk, use: 'sig' }] });
});

test('both documents carry their media type in production, and are watched as surfaces', () => {
  const header = (source, key) =>
    vercelConfig.headers.find((rule) => rule.source === source)?.headers.find((entry) => entry.key === key)?.value;
  assert.equal(header(DIRECTORY_PATH, 'Content-Type'), DIRECTORY_MEDIA_TYPE);
  assert.equal(header(SIGNATURE_AGENT_CARD_PATH, 'Content-Type'), 'application/json; charset=utf-8');

  assert.ok(WELL_KNOWN_SURFACE_PATHS.includes(DIRECTORY_PATH));
  assert.ok(WELL_KNOWN_SURFACE_PATHS.includes(SIGNATURE_AGENT_CARD_PATH));
});
