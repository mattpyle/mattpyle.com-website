import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { sign } from 'web-bot-auth';
import { signerFromJWK, verifierFromJWK } from 'web-bot-auth/crypto';
import { classifyClient, isSelfAuditUa } from '../src/lib/agent-hits.mjs';
import {
  ARGUS_AGENT_TOKEN,
  ARGUS_DIRECTORY_PATH,
  ARGUS_SIGNATURE_AGENT_CARD_PATH,
  ARGUS_USER_AGENT,
  buildArgusDirectory,
  buildArgusSignatureAgentCard,
} from '../src/lib/argus-identity.mjs';
import { STEWARD_USER_AGENT, buildDirectory, buildSignatureAgentCard } from '../src/lib/steward-identity.mjs';
import { DIRECTORY_PATH, createKeyCache, identifyRequest } from '../src/lib/web-bot-auth.mjs';
import { PRODUCTION_ORIGIN as SITE_ORIGIN } from '../src/data/site-origin.mjs';

const readJson = (relative) => JSON.parse(readFileSync(new URL(`../${relative}`, import.meta.url), 'utf8'));

const ARGUS_DIRECTORY = `${SITE_ORIGIN}${ARGUS_DIRECTORY_PATH}`;
const STEWARD_DIRECTORY = `${SITE_ORIGIN}${DIRECTORY_PATH}`;
const SIGNED_AT = new Date('2026-12-28T12:00:00Z');

async function keyPair() {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const { kty, crv, x, d } = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const { keyid } = await verifierFromJWK({ kty, crv, x });
  return { privateJwk: { kty, crv, x, d }, publicJwk: { kty, crv, x, kid: keyid } };
}

async function signedRequest({ privateJwk, agent, ua }) {
  const url = `${SITE_ORIGIN}/llms.txt`;
  const headers = { 'User-Agent': ua, 'Signature-Agent': agent };
  const { signatureInput, signature } = await sign(new Request(url, { headers }), {
    signer: await signerFromJWK(privateJwk),
    label: 'sig1',
    created: SIGNED_AT,
    expires: new Date(SIGNED_AT.getTime() + 300_000),
    additionalComponents: ['@path'],
  });
  return new Request(url, { headers: { ...headers, 'Signature-Input': signatureInput, Signature: signature } });
}

async function site() {
  const argus = await keyPair();
  const steward = await keyPair();
  const documents = {
    [ARGUS_DIRECTORY]: buildArgusDirectory([argus.publicJwk]),
    [STEWARD_DIRECTORY]: buildDirectory([steward.publicJwk]),
  };
  const fetchImpl = async (url) =>
    documents[String(url)]
      ? new Response(JSON.stringify(documents[String(url)]), { status: 200 })
      : new Response('not found', { status: 404 });
  const identify = async (request) => identifyRequest(await request, { cache: createKeyCache(), fetchImpl, now: SIGNED_AT });
  return { argus, steward, identify };
}

for (const [form, agent] of [
  ['a bare String', `"${ARGUS_DIRECTORY}"`],
  ['a dictionary member', `sig1="${ARGUS_DIRECTORY}"`],
]) {
  test(`a request signed with Argus's key, naming its directory as ${form}, verifies as argus`, async () => {
    const { argus, identify } = await site();
    assert.deepEqual(await identify(signedRequest({ privateJwk: argus.privateJwk, agent, ua: ARGUS_USER_AGENT })), {
      family: 'argus',
      verification: 'signed',
      signerHost: null,
      unverified: null,
    });
  });
}

test("neither agent's key verifies as the other", async () => {
  const { argus, steward, identify } = await site();
  for (const [name, privateJwk, directory, ua, family] of [
    ["Steward's key under Argus's directory", steward.privateJwk, ARGUS_DIRECTORY, ARGUS_USER_AGENT, 'argus'],
    ["Argus's key under Steward's directory", argus.privateJwk, STEWARD_DIRECTORY, STEWARD_USER_AGENT, 'steward-audit'],
    ["Argus's key under the bare origin", argus.privateJwk, SITE_ORIGIN, ARGUS_USER_AGENT, 'argus'],
  ]) {
    const identity = await identify(signedRequest({ privateJwk, agent: `"${directory}"`, ua }));
    assert.equal(identity.verification, 'self-reported', name);
    assert.equal(identity.family, family, name);
  }
});

test("the directory decides the name, so Steward's signature under Argus's User-Agent is still Steward's", async () => {
  const { steward, identify } = await site();
  const request = signedRequest({ privateJwk: steward.privateJwk, agent: `"${STEWARD_DIRECTORY}"`, ua: ARGUS_USER_AGENT });
  const { family, verification } = await identify(request);
  assert.deepEqual({ family, verification }, { family: 'steward-audit', verification: 'signed' });
});

test("Argus's User-Agent is counted under its own name", () => {
  assert.equal(classifyClient(ARGUS_USER_AGENT), 'argus');
  assert.equal(isSelfAuditUa(ARGUS_USER_AGENT), true);
  assert.equal(classifyClient(STEWARD_USER_AGENT), 'steward-audit');
});

test("Argus's card names its own URL and its own directory, and shares neither with Steward", () => {
  const card = buildArgusSignatureAgentCard(SITE_ORIGIN);
  const stewardCard = buildSignatureAgentCard(SITE_ORIGIN);
  assert.equal(card.client_id, `${SITE_ORIGIN}${ARGUS_SIGNATURE_AGENT_CARD_PATH}`);
  assert.equal(card.jwks_uri, ARGUS_DIRECTORY);
  assert.equal(card.web_bot_auth['expected-user-agent'], ARGUS_USER_AGENT);
  assert.equal(card.web_bot_auth['rfc9309-product-token'], ARGUS_AGENT_TOKEN);
  for (const field of ['client_id', 'client_name', 'client_uri', 'jwks_uri']) {
    assert.notEqual(card[field], stewardCard[field], field);
  }
});

test("Argus's committed keys are public, each kid is its thumbprint, and none is Steward's", async () => {
  const { keys } = readJson('src/data/argus-signing-keys.json');
  const stewardKeys = readJson('src/data/steward-signing-keys.json').keys.map(({ x }) => x);
  assert.ok(keys.length > 0, 'src/data/argus-signing-keys.json holds no key');
  for (const key of keys) {
    assert.deepEqual(Object.keys(key).sort(), ['crv', 'kid', 'kty', 'use', 'x']);
    assert.equal(key.kid, (await verifierFromJWK(key)).keyid);
    assert.equal(stewardKeys.includes(key.x), false, 'Argus and Steward share a key');
  }
});
