import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { verifierFromJWK } from 'web-bot-auth/crypto';
import {
  SIGNATURE_AGENT_CARD_URL,
  generateSigningKey,
  jwkThumbprint,
  signerFromJwk,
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

function received(url, method, headers) {
  return new Request(url, { method, headers: { 'user-agent': STEWARD_USER_AGENT, ...headers } });
}

function siteDocuments(publicJwk) {
  const card = buildSignatureAgentCard(SITE_ORIGIN);
  const directory = buildDirectory([publicJwk]);
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url) === card.client_id) return new Response(JSON.stringify(card), { status: 200 });
    if (String(url) === card.jwks_uri) return new Response(JSON.stringify(directory), { status: 200 });
    return new Response('not found', { status: 404 });
  };
  return { fetchImpl, calls };
}

test("a Steward signature verifies through the site's card and directory, as steward-audit", async () => {
  const { privateJwk, publicJwk } = generateSigningKey();
  const url = new URL('https://www.mattpyle.com/llms.txt');
  const request = received(url.href, 'GET', signerFromJwk(privateJwk).headersFor(url, 'GET', SIGNED_AT));
  const { fetchImpl, calls } = siteDocuments(publicJwk);

  const signer = await verifyRequestSignature(request, { cache: createKeyCache(), fetchImpl, now: SIGNED_AT });
  assert.deepEqual(signer, { identifier: SIGNATURE_AGENT_CARD_URL });
  assert.deepEqual(calls, [SIGNATURE_AGENT_CARD_URL, `${SITE_ORIGIN}${DIRECTORY_PATH}`]);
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

test('the two thumbprint implementations agree', async () => {
  const { publicJwk } = generateSigningKey();
  assert.equal(jwkThumbprint(publicJwk.x), (await verifierFromJWK(publicJwk)).keyid);
});

test('the URL every signature names is the card, and the card says so', () => {
  const card = buildSignatureAgentCard(SITE_ORIGIN);
  assert.equal(`${SITE_ORIGIN}${SIGNATURE_AGENT_CARD_PATH}`, SIGNATURE_AGENT_CARD_URL);
  assert.equal(card.client_id, SIGNATURE_AGENT_CARD_URL);
  assert.equal(card.jwks_uri, `${SITE_ORIGIN}${DIRECTORY_PATH}`);
  assert.equal('jwks' in card, false, 'a card carries jwks or jwks_uri, never both');
  assert.equal(card.web_bot_auth['rfc9309-product-token'], STEWARD_AGENT_TOKEN);
  assert.equal(card.web_bot_auth.trigger, 'fetcher');
  assert.equal(card.web_bot_auth['rfc9309-compliance'], true);
});

test("the site counts the card and the directory as Steward's, and nobody else's", () => {
  const signers = KNOWN_SIGNERS.filter(({ family }) => family === 'steward-audit').map(({ identifier }) => identifier);
  assert.deepEqual(signers.sort(), [SIGNATURE_AGENT_CARD_URL, `${SITE_ORIGIN}${DIRECTORY_PATH}`].sort());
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

test('both documents carry their media type in production and locally, and are watched as surfaces', () => {
  const header = (source, key) =>
    vercelConfig.headers.find((rule) => rule.source === source)?.headers.find((entry) => entry.key === key)?.value;
  assert.equal(header(DIRECTORY_PATH, 'Content-Type'), DIRECTORY_MEDIA_TYPE);
  assert.equal(header(SIGNATURE_AGENT_CARD_PATH, 'Content-Type'), 'application/json; charset=utf-8');

  const server = read('scripts/serve-built-site.mjs');
  assert.ok(server.includes(`'${DIRECTORY_PATH}': '${DIRECTORY_MEDIA_TYPE}'`));
  assert.ok(server.includes(`'${SIGNATURE_AGENT_CARD_PATH}': 'application/json; charset=utf-8'`));

  assert.ok(WELL_KNOWN_SURFACE_PATHS.includes(DIRECTORY_PATH));
  assert.ok(WELL_KNOWN_SURFACE_PATHS.includes(SIGNATURE_AGENT_CARD_PATH));
});
