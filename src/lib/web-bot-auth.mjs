import { verify } from 'web-bot-auth';
import { verifierFromJWK } from 'web-bot-auth/crypto';
import { NO_VERIFICATION, SELF_REPORTED, classifyClient, isPageClient } from './agent-hits.mjs';
import { clientKind } from './activity-summary.mjs';
import { BOT_RANGES } from '../data/bot-ranges.mjs';
import { formatLogLine } from './agent-surfaces.mjs';

export const DIRECTORY_PATH = '/.well-known/http-message-signatures-directory';

export const ACCEPT_SIGNATURE =
  'sig1=("@authority" "signature-agent";key="sig1");created;expires;keyid;tag="web-bot-auth"';

export const KNOWN_SIGNERS = Object.freeze([
  { identifier: `https://agent.bot.goog${DIRECTORY_PATH}`, family: 'google-agent' },
  { identifier: `https://chatgpt.com${DIRECTORY_PATH}`, family: 'chatgpt-agent' },
  { identifier: `https://www.mattpyle.com${DIRECTORY_PATH}`, family: 'steward-audit' },
  { identifier: 'https://www.mattpyle.com/.well-known/argus/http-message-signatures-directory', family: 'argus' },
]);

const SIGNER_FAMILY = new Map(KNOWN_SIGNERS.map(({ identifier, family }) => [identifier, family]));

const SIGNED_FAMILIES = new Set(KNOWN_SIGNERS.map(({ family }) => family));

/**
 * @type {Map<string, Array<{ v6: boolean, base: bigint, mask: bigint }>> | null}
 */
let rangesByFamily = null;

function ranges() {
  if (rangesByFamily) return rangesByFamily;
  rangesByFamily = new Map();
  for (const { family, prefixes } of BOT_RANGES.sources ?? []) {
    const list = rangesByFamily.get(family) ?? [];
    for (const prefix of prefixes ?? []) {
      const parsed = parseCidr(prefix);
      if (parsed) list.push(parsed);
    }
    rangesByFamily.set(family, list);
  }
  return rangesByFamily;
}

export function rangeFamilies() {
  return [...ranges().keys()];
}

/**
 * @param {string} address
 * @returns {{ v6: boolean, value: bigint } | null}
 */
export function parseAddress(address) {
  if (typeof address !== 'string') return null;
  const text = address.trim().toLowerCase();
  const mapped = text.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped) return parseAddress(mapped[1]);
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(text)) {
    const octets = text.split('.').map(Number);
    if (octets.some((octet) => octet > 255)) return null;
    return { v6: false, value: octets.reduce((sum, octet) => (sum << 8n) | BigInt(octet), 0n) };
  }
  if (!/^[0-9a-f:]+$/.test(text) || !text.includes(':')) return null;
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  if (groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;
  return { v6: true, value: groups.reduce((sum, group) => (sum << 16n) | BigInt(parseInt(group, 16)), 0n) };
}

/**
 * @param {string} cidr
 * @returns {{ v6: boolean, base: bigint, mask: bigint } | null}
 */
function parseCidr(cidr) {
  const [address, bitsText] = String(cidr).split('/');
  const parsed = parseAddress(address);
  const bits = Number(bitsText);
  if (!parsed || !Number.isInteger(bits)) return null;
  const width = parsed.v6 ? 128n : 32n;
  if (bits < 0 || BigInt(bits) > width) return null;
  const mask = ((1n << width) - 1n) ^ ((1n << (width - BigInt(bits))) - 1n);
  return { v6: parsed.v6, base: parsed.value & mask, mask };
}

/**
 * @param {string} family
 * @param {string | null | undefined} address
 */
export function inPublishedRange(family, address) {
  const list = ranges().get(family);
  if (!list || !address) return false;
  const parsed = parseAddress(address);
  if (!parsed) return false;
  return list.some((range) => range.v6 === parsed.v6 && (parsed.value & range.mask) === range.base);
}

/**
 * @param {{ ua?: string | null, signer?: { identifier: string } | null, address?: string | null }} observed
 * @returns {{ family: string, verification: string }}
 */
export function classifyVerification({ ua, signer = null, address = null }) {
  const uaFamily = classifyClient(ua);
  if (signer) {
    const known = SIGNER_FAMILY.get(signer.identifier);
    if (known) return { family: known, verification: 'signed' };
    if (!SIGNED_FAMILIES.has(uaFamily) && clientKind(uaFamily) !== 'agent') {
      return { family: uaFamily, verification: 'signed' };
    }
  }
  if (inPublishedRange(uaFamily, address)) return { family: uaFamily, verification: 'ip-verified' };
  if (isPageClient(uaFamily)) return { family: uaFamily, verification: SELF_REPORTED };
  return { family: uaFamily, verification: NO_VERIFICATION };
}

/**
 * @param {{ identifier: string } | null | undefined} signer
 * @returns {string | null}
 */
export function signerHostFor(signer) {
  if (!signer || SIGNER_FAMILY.has(signer.identifier)) return null;
  try {
    const host = new URL(signer.identifier).hostname.toLowerCase();
    return host || null;
  } catch {
    return null;
  }
}

export const DIRECTORY_TTL_MS = 60 * 60 * 1000;

export const NEGATIVE_TTL_MS = 5 * 60 * 1000;

export const MAX_DIRECTORY_FETCHES_PER_HOUR = 20;

const MAX_CACHED_IDENTIFIERS = 64;

const FETCH_TIMEOUT_MS = 2000;
const MAX_KEY_SET_BYTES = 64 * 1024;
const MAX_KEYS = 16;

const MAX_SIGNATURES = 4;

const TEST_KEY_X = new Set(['JrQLj5P_89iXES9-vFgrIy29clF9CC_oPPsw3c5D0bs']);

export function createKeyCache({ now = () => Date.now() } = {}) {
  return {
    now,
    /** @type {Map<string, { verifiers: any[] | null, expires: number, pending?: Promise<any[] | null> }>} */
    entries: new Map(),
    /** @type {number[]} */
    fetches: [],
    knownFetches: [],
  };
}

const defaultCache = createKeyCache();

/**
 * @param {string} value
 * @returns {URL | null}
 */
export function fetchableUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  const host = url.hostname.toLowerCase();
  if (!host.includes('.') || host.startsWith('[') || /^\d+(\.\d+){3}$/.test(host)) return null;
  if (/(^|\.)(localhost|local|internal|localdomain|home\.arpa)$/.test(host)) return null;
  return url;
}

/**
 * @param {URL} url
 * @returns {string | null}
 */
export function keyDirectoryForBareOrigin(url) {
  const bareOrigin = url.pathname === '/' && !url.search && !url.hash;
  return bareOrigin ? `${url.origin}${DIRECTORY_PATH}` : null;
}

/**
 * @param {string} uri
 * @returns {{ fetchUrl: string, identifier: string } | null}
 */
export function resolveMember(uri) {
  const url = typeof uri === 'string' ? fetchableUrl(uri) : null;
  if (!url) return null;
  const directory = keyDirectoryForBareOrigin(url);
  if (directory) return { fetchUrl: directory, identifier: directory };
  return { fetchUrl: url.href, identifier: `${url.origin}${url.pathname}` };
}

const SF_STRING = String.raw`"((?:[^"\\]|\\.)*)"`;
const LEGACY_STRING = new RegExp(`^${SF_STRING}$`);
const DICTIONARY_MEMBER = new RegExp(`^([a-z*][a-z0-9_\\-.*]*)=${SF_STRING}(.*)$`);

/**
 * @param {string} header
 * @returns {string | null}
 */
export function usableSignatureAgent(header) {
  const text = header.trim();
  if (text.startsWith('"')) return LEGACY_STRING.test(text) ? text : null;
  const members = new Map();
  for (const member of topLevelMembers(text)) {
    const [, name, uri, parameters] = member.match(DICTIONARY_MEMBER) ?? [];
    if (!name) continue;
    if (parameters === '' && fetchableUrl(uri)) members.set(name, member);
    else members.delete(name);
  }
  return members.size > 0 ? [...members.values()].join(', ') : null;
}

function spendFetch(cache, known) {
  const lane = known ? 'knownFetches' : 'fetches';
  const now = cache.now();
  cache[lane] = cache[lane].filter((at) => now - at < 60 * 60 * 1000);
  if (cache[lane].length >= MAX_DIRECTORY_FETCHES_PER_HOUR) return false;
  cache[lane].push(now);
  return true;
}

async function readCapped(response, limit) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) return null;
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

async function fetchJson(url, cache, fetchImpl, accept, known) {
  if (!fetchableUrl(url) || !spendFetch(cache, known)) return null;
  try {
    const response = await fetchImpl(url, {
      headers: { Accept: accept },
      redirect: 'manual',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (response.status !== 200) return null;
    const text = await readCapped(response, MAX_KEY_SET_BYTES);
    return text === null ? null : JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * @param {unknown} keySet
 */
export async function verifiersFromKeySet(keySet) {
  if (!keySet || typeof keySet !== 'object' || !Array.isArray(keySet.keys)) return null;
  if (keySet.keys.length === 0 || keySet.keys.length > MAX_KEYS) return null;
  const verifiers = [];
  for (const jwk of keySet.keys) {
    if (!jwk || typeof jwk !== 'object' || TEST_KEY_X.has(jwk.x)) continue;
    try {
      verifiers.push(await verifierFromJWK(jwk));
    } catch {
      continue;
    }
  }
  return verifiers.length > 0 ? verifiers : null;
}

async function fetchVerifiers(resolved, cache, fetchImpl) {
  const known = SIGNER_FAMILY.has(resolved.identifier);
  const accept =
    resolved.identifier.endsWith(DIRECTORY_PATH)
      ? 'application/http-message-signatures-directory+json'
      : 'application/jwk-set+json, application/json';
  return verifiersFromKeySet(await fetchJson(resolved.fetchUrl, cache, fetchImpl, accept, known));
}

/**
 * @returns {Promise<any[] | null>}
 */
async function cachedVerifiers(resolved, cache, fetchImpl) {
  const now = cache.now();
  const key = resolved.identifier;
  const entry = cache.entries.get(key);
  if (entry?.pending) return entry.pending;
  if (entry && entry.expires > now) return entry.verifiers;

  if (!entry && cache.entries.size >= MAX_CACHED_IDENTIFIERS) {
    cache.entries.delete(cache.entries.keys().next().value);
  }

  const pending = fetchVerifiers(resolved, cache, fetchImpl).catch(() => null);
  cache.entries.set(key, { verifiers: entry?.verifiers ?? null, expires: 0, pending });
  const verifiers = await pending;
  const kept = verifiers ?? entry?.verifiers ?? null;
  cache.entries.set(key, {
    verifiers: kept,
    expires: now + (verifiers ? DIRECTORY_TTL_MS : NEGATIVE_TTL_MS),
  });
  return kept;
}

/**
 * @param {string | null} header
 * @returns {string[]}
 */
function topLevelMembers(header) {
  const members = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  const text = header ?? '';
  for (let index = 0; index <= text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '\\') index += 1;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    else if ((char === ',' && depth === 0) || char === undefined) {
      members.push(text.slice(start, index).trim());
      start = index + 1;
    }
  }
  return members;
}

/**
 * @param {string | null} header
 * @returns {string[]}
 */
export function signatureLabels(header) {
  return topLevelMembers(header).flatMap((member) => member.match(/^([a-z*][a-z0-9_\-.*]*)/)?.[1] ?? []);
}

/**
 * @param {{ uri?: unknown, type?: unknown } | null | undefined} member
 * @param {{ cache?: ReturnType<typeof createKeyCache>, fetchImpl?: typeof fetch, verifiersFor?: (resolved: { identifier: string }) => Promise<any[] | null> }} [options]
 * @returns {Promise<{ identifier: string, verifiers: any[] | null } | null>}
 */
export async function verifiersForMember(member, { cache = defaultCache, fetchImpl = fetch, verifiersFor } = {}) {
  const resolved = member ? resolveMember(member.uri) : null;
  if (!resolved) return null;
  const verifiers = verifiersFor ? await verifiersFor(resolved) : await cachedVerifiers(resolved, cache, fetchImpl);
  return { identifier: resolved.identifier, verifiers };
}

/**
 * @param {Request} request
 * @param {{ cache?: ReturnType<typeof createKeyCache>, fetchImpl?: typeof fetch, now?: Date, verifiersFor?: (resolved: { identifier: string }) => Promise<any[] | null> }} [options]
 * @returns {Promise<{ identifier: string } | null>}
 */
export async function verifyRequestSignature(request, options = {}) {
  const { cache = defaultCache, fetchImpl = fetch, now, verifiersFor } = options;
  try {
    const headers = request.headers;
    if (!headers.get('signature') || !headers.get('signature-input') || !headers.get('signature-agent')) {
      return null;
    }
    const offered = headers.get('signature-agent');
    const usable = usableSignatureAgent(offered);
    if (!usable) return null;
    let signed = request;
    if (usable !== offered.trim()) {
      const kept = new Headers(headers);
      kept.set('signature-agent', usable);
      signed = new Request(request.url, { method: request.method, headers: kept });
    }

    let identifier = null;
    const attempt = async (label) => {
      await verify(signed, {
        label,
        now,
        clockSkew: 60,
        resolver: async (candidate) => {
          const found = await verifiersForMember(candidate.signatureAgent, { cache, fetchImpl, verifiersFor });
          if (!found) throw new Error('no resolvable Signature-Agent member');
          const verifier = found.verifiers?.find((candidateVerifier) => candidateVerifier.keyid === candidate.keyid);
          if (!verifier) return undefined;
          identifier = found.identifier;
          return verifier;
        },
      });
      return identifier;
    };

    try {
      return { identifier: await attempt(undefined) };
    } catch (error) {
      if (error?.code !== 'LabelRequired') return null;
    }
    for (const label of signatureLabels(headers.get('signature-input')).slice(0, MAX_SIGNATURES)) {
      try {
        return { identifier: await attempt(label) };
      } catch {
        continue;
      }
    }
    return null;
  } catch {
    return null;
  }
}

const MEMBER_FORMS = Object.freeze([
  [/^$/, 'member'],
  [/^; *type=directory$/, 'member-directory'],
  [/^; *type=jwks_uri$/, 'member-jwks-uri'],
  [/^; *type=cimd$/, 'member-cimd'],
]);

const KNOWN_SIGNER_HOSTS = new Set(KNOWN_SIGNERS.map(({ identifier }) => new URL(identifier).hostname));

/**
 * @param {string} header
 * @returns {{ form: string, host: string | null }}
 */
export function describeSignatureAgent(header) {
  const text = (header ?? '').trim();
  let form = 'unparsed';
  let uri = null;
  if (text.startsWith('"')) {
    const string = text.match(LEGACY_STRING);
    if (string) [form, uri] = ['string', string[1]];
  } else {
    const [, name, memberUri, parameters] = topLevelMembers(text)[0]?.match(DICTIONARY_MEMBER) ?? [];
    if (name) {
      uri = memberUri;
      form = MEMBER_FORMS.find(([shape]) => shape.test(parameters))?.[1] ?? 'member-other';
    }
  }
  const url = uri === null ? null : fetchableUrl(uri);
  return { form, host: url ? url.hostname.toLowerCase() : null };
}

/**
 * @param {Headers} headers
 * @returns {{ form: string, host: string | null, knownSigner: boolean } | null}
 */
function unverifiedSignature(headers) {
  const offered = headers.get('signature-agent');
  if (offered === null) return null;
  const { form, host } = describeSignatureAgent(offered);
  return { form, host, knownSigner: host !== null && KNOWN_SIGNER_HOSTS.has(host) };
}

/**
 * @param {string} host
 * @param {string} header
 */
function logSignerForm(host, header) {
  const { form } = describeSignatureAgent(usableSignatureAgent(header) ?? '');
  console.log(formatLogLine('signer-form', { host, form, offered: describeSignatureAgent(header).form }));
}

/**
 * @param {Request} request
 * @param {{ address?: string | null, cache?: ReturnType<typeof createKeyCache>, fetchImpl?: typeof fetch, now?: Date }} [options]
 * @returns {Promise<{ family: string, verification: string, signerHost: string | null, unverified: { form: string, host: string | null, knownSigner: boolean } | null }>}
 */
export async function identifyRequest(request, { address = null, ...options } = {}) {
  const ua = request.headers.get('user-agent');
  let unverified = null;
  try {
    unverified = unverifiedSignature(request.headers);
    const signer = await verifyRequestSignature(request, options);
    const signerHost = signerHostFor(signer);
    if (signerHost) logSignerForm(signerHost, request.headers.get('signature-agent') ?? '');
    return {
      ...classifyVerification({ ua, signer, address }),
      signerHost,
      unverified: signer ? null : unverified,
    };
  } catch {
    return { ...classifyVerification({ ua, address: null }), signerHost: null, unverified };
  }
}
