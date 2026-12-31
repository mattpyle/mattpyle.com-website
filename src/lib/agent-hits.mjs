import { AGENT_SURFACE_PATHS, WELL_KNOWN_SURFACE_PATHS } from './agent-surfaces.mjs';
import { PAGE_PATHS } from '../data/page-paths.mjs';
import { visitsBudgetFor } from './store-budget.mjs';

export const KEY_VERSION = 'v2';

export const LEGACY_KEY_VERSION = 'v1';

export const KEY_VERSIONS = Object.freeze([LEGACY_KEY_VERSION, KEY_VERSION]);

export const SELF_REPORTED = 'self-reported';

export const VERIFICATION_STATES = Object.freeze(['signed', SELF_REPORTED]);

const LEGACY_SELF_REPORTED = new Set(['claimed', 'ip-verified']);

/** @param {string} state */
function currentState(state) {
  return LEGACY_SELF_REPORTED.has(state) ? SELF_REPORTED : state;
}

export const NO_VERIFICATION = '';

const STATES = new Set([...VERIFICATION_STATES, NO_VERIFICATION]);

export function isVerificationState(state) {
  return STATES.has(state);
}

export const EVENTS = ['surface', 'markdown', 'page'];

export const COUNTER_TIME_ZONE = 'UTC';

/**
 * @param {Date} date
 * @returns {string}
 */
export function counterDay(date) {
  return date.toISOString().slice(0, 10);
}

/**
 * @param {Date} date
 * @returns {string}
 */
export function counterHour(date) {
  return date.toISOString().slice(11, 13);
}

export const UNNAMED_BOT_FAMILY = 'other-bot';
export const FALLBACK_FAMILY = 'other';
export const ABSENT_FAMILY = 'none';
export const BROWSER_FAMILY = 'browser';

const UNNAMED_FAMILIES = new Set([UNNAMED_BOT_FAMILY, FALLBACK_FAMILY, ABSENT_FAMILY, BROWSER_FAMILY]);

const OWN_PROGRAMS = Object.freeze([
  { family: 'steward-audit', match: /^steward-audit\//i },
  { family: 'argus', match: /\bargus site inspector\b/i },
  { family: 'audit-consultant', match: /^audit-consultant\//i },
]);

export const SELF_AUDIT_FAMILIES = Object.freeze(OWN_PROGRAMS.map(({ family }) => family));
export const SELF_AUDIT_TAG = 'self';

const SELF_AUDITORS = new Set(SELF_AUDIT_FAMILIES);

/**
 * @param {string} family
 * @returns {boolean}
 */
export function isSelfAuditFamily(family) {
  return SELF_AUDITORS.has(family);
}

/**
 * @param {string | null | undefined} ua
 * @returns {boolean}
 */
export function isSelfAuditUa(ua) {
  return isSelfAuditFamily(classifyClient(ua));
}

const BOT_WORDS = /bot\b|crawler|spider|slurp|scrap|fetcher|feed|monitor|http-client/i;

const CONTACT_DETAILS = /https?:\/\/\S+|\S+@\S+/gi;

const SAYS_IT_IS_A_BOT = new RegExp(`compatible;|${CONTACT_DETAILS.source}|${BOT_WORDS.source}`, 'i');

const BROWSER_PREFIX = /^mozilla[/ ]\d/i;

const BROWSER_ENGINE = /\b(chrome|safari|firefox|edg|opr|trident)\//i;

const BROWSER_TOKENS = new Set([
  'mozilla', 'applewebkit', 'chrome', 'chromium', 'headlesschrome', 'crios', 'safari', 'version', 'mobile',
  'gecko', 'firefox', 'fxios', 'edg', 'edga', 'edgios', 'opr', 'trident', 'khtml', 'compatible', 'msie',
]);

const GENERIC_BOT_WORDS = new Set(['bot', 'robot', 'crawler', 'webcrawler', 'spider', 'scraper', 'fetcher', 'feed', 'monitor', 'http-client']);

const PRODUCT_TOKEN = /(?<![a-z0-9._-])([a-z][a-z0-9._-]{1,39})(?![a-z0-9._-])(\/v?\d)?/gi;

const NAME_AFTER_COMPATIBLE = /compatible;\s*([a-z][a-z0-9._-]{1,39})(?![a-z0-9._-])/i;

const CLIENT_NAME_SHAPE = /^[a-z][a-z0-9_-]{1,39}$/;

/**
 * @param {unknown} name
 * @returns {name is string}
 */
export function isClientName(name) {
  return typeof name === 'string' && CLIENT_NAME_SHAPE.test(name) && !UNNAMED_FAMILIES.has(name) && !isSelfAuditFamily(name);
}

/**
 * @param {string} ua
 * @returns {string | null}
 */
function clientNameFrom(ua) {
  const text = ua.replace(CONTACT_DETAILS, ' ').trim();
  const usable = (/** @type {string} */ name) => !BROWSER_TOKENS.has(name) && !GENERIC_BOT_WORDS.has(name);
  const tokens = [...text.matchAll(PRODUCT_TOKEN)]
    .map(([whole, name, version]) => ({ whole, name: name.toLowerCase(), versioned: Boolean(version) }))
    .filter(({ name }) => usable(name));
  const declared = text.match(NAME_AFTER_COMPATIBLE)?.[1].toLowerCase();
  const found =
    tokens.find(({ name, versioned }) => versioned && BOT_WORDS.test(name))?.name ??
    (declared && usable(declared) ? declared : undefined) ??
    tokens.find(({ versioned }) => versioned)?.name ??
    tokens.find(({ name }) => BOT_WORDS.test(name))?.name ??
    tokens.find(({ whole }) => whole === text)?.name;
  const name = found?.replaceAll('.', '-').replace(/[-_]+$/, '');
  return isClientName(name) ? name : null;
}

/**
 * @param {string | null | undefined} ua
 * @returns {string}
 */
function unnamedFamilyFor(ua) {
  if (!ua || !ua.trim()) return ABSENT_FAMILY;
  if (BOT_WORDS.test(ua) || ua.search(CONTACT_DETAILS) !== -1) return UNNAMED_BOT_FAMILY;
  return BROWSER_PREFIX.test(ua) && BROWSER_ENGINE.test(ua) ? BROWSER_FAMILY : FALLBACK_FAMILY;
}

/**
 * @param {string | null | undefined} ua
 * @returns {string}
 */
export function classifyClient(ua) {
  if (!ua || !ua.trim()) return ABSENT_FAMILY;
  const own = OWN_PROGRAMS.find(({ match }) => match.test(ua));
  if (own) return own.family;
  const looksLikeABrowser = BROWSER_PREFIX.test(ua) && !SAYS_IT_IS_A_BOT.test(ua);
  return (looksLikeABrowser ? null : clientNameFrom(ua)) ?? unnamedFamilyFor(ua);
}

/**
 * @param {string} family
 */
export function isPageClient(family) {
  return family === UNNAMED_BOT_FAMILY || !UNNAMED_FAMILIES.has(family);
}

/** @param {unknown} family */
function isCountedFamily(family) {
  return typeof family === 'string' && (UNNAMED_FAMILIES.has(family) || isSelfAuditFamily(family) || isClientName(family));
}

export const MCP_ENDPOINT_PATH = '/mcp';

export const A2A_ENDPOINT_PATH = '/a2a';

const NAMED_SURFACES = new Set([...AGENT_SURFACE_PATHS, ...WELL_KNOWN_SURFACE_PATHS, MCP_ENDPOINT_PATH, A2A_ENDPOINT_PATH]);
const WELL_KNOWN_PREFIX = '/.well-known/';

export const UNNAMED_WELL_KNOWN = '/.well-known/*';

export const UNNAMED_PAGE = '/*';

const PUBLISHED_PAGES = new Set(PAGE_PATHS);

/** @param {string} page */
export function isPublishedPage(page) {
  return PUBLISHED_PAGES.has(page);
}

const MAX_PATH_LENGTH = 96;
const MAX_PATH_SEGMENTS = 4;
const PAGE_PATH_SHAPE = /^\/[a-z0-9\-/]*$/;

function normalize(pathname) {
  if (pathname.length > 1 && pathname.endsWith('/')) return pathname.slice(0, -1);
  return pathname;
}

/**
 * @param {string} event
 * @param {string} pathname
 * @returns {string}
 */
export function counterPath(event, pathname) {
  const path = normalize(pathname);
  if (event === 'surface') {
    if (NAMED_SURFACES.has(path)) return path;
    if (path.startsWith(WELL_KNOWN_PREFIX)) return UNNAMED_WELL_KNOWN;
    return UNNAMED_PAGE;
  }
  const page = path === '' ? '/' : path;
  if (page.length > MAX_PATH_LENGTH) return UNNAMED_PAGE;
  if (page.split('/').length - 1 > MAX_PATH_SEGMENTS) return UNNAMED_PAGE;
  if (!PAGE_PATH_SHAPE.test(page)) return UNNAMED_PAGE;
  if (event === 'page' && !PUBLISHED_PAGES.has(page)) return UNNAMED_PAGE;
  return page;
}

/** @param {string} [version] */
export function daysKeyFor(version = KEY_VERSION) {
  return `hits:${version}:days`;
}

/**
 * @param {string} day
 * @param {string} [version]
 * @returns {string}
 */
export function dayKeyFor(day, version = KEY_VERSION) {
  return `hits:${version}:day:${day}`;
}

export const DAYS_KEY = daysKeyFor();

/** @param {string} [version] */
export function monthsKeyFor(version = KEY_VERSION) {
  return `hits:${version}:months`;
}

export const MONTHS_KEY = monthsKeyFor();

/**
 * @param {string} month
 * @param {string} [version]
 * @returns {string}
 */
export function monthKeyFor(month, version = KEY_VERSION) {
  return `hits:${version}:month:${month}`;
}

export const CLOSED_DAYS_KEY = `hits:${KEY_VERSION}:closed`;

export const ROLLUP_LOCK_KEY = `hits:${LEGACY_KEY_VERSION}:rollup`;

/**
 * @param {string} day
 * @returns {string}
 */
export function monthOf(day) {
  return day.slice(0, 7);
}

export function isCounterMonth(month) {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(month);
}

const FIELD_DELIMITER = '|';

/**
 * @param {string} day
 * @param {string} [version]
 */
export function signersKeyFor(day, version = KEY_VERSION) {
  return `hits:${version}:signers:${day}`;
}

export const MAX_SIGNER_HOSTS_PER_DAY = 16;

export const OTHER_SIGNER_HOST = 'other-host';

const MAX_SIGNER_HOST_LENGTH = 253;

const SIGNER_HOST_SHAPE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

/**
 * @param {unknown} host
 */
export function isSignerHost(host) {
  if (typeof host !== 'string') return false;
  if (host === OTHER_SIGNER_HOST) return true;
  return host.length <= MAX_SIGNER_HOST_LENGTH && SIGNER_HOST_SHAPE.test(host);
}

/**
 * @param {string | null | undefined} host
 * @param {Iterable<string>} seenHosts
 * @returns {string | null}
 */
export function signerHostField(host, seenHosts) {
  if (!host || !isSignerHost(host) || host === OTHER_SIGNER_HOST) return null;
  const seen = new Set(seenHosts);
  seen.delete(OTHER_SIGNER_HOST);
  if (seen.has(host) || seen.size < MAX_SIGNER_HOSTS_PER_DAY) return host;
  return OTHER_SIGNER_HOST;
}

/**
 * @param {string} field
 * @returns {{ hour: string, host: string } | null}
 */
export function parseSignerField(field) {
  const parts = field.split(FIELD_DELIMITER);
  if (parts.length !== 2) return null;
  const [hour, host] = parts;
  if (!/^\d{2}$/.test(hour) || !isSignerHost(host)) return null;
  return { hour, host };
}

/** @param {string[]} fields */
export function signerHostsFrom(fields) {
  const hosts = new Set();
  for (const field of fields ?? []) {
    const parsed = parseSignerField(String(field));
    if (parsed && parsed.host !== OTHER_SIGNER_HOST) hosts.add(parsed.host);
  }
  return hosts;
}

/**
 * @param {string} day
 * @param {string} [version]
 */
export function clientNamesKeyFor(day, version = KEY_VERSION) {
  return `hits:${version}:names:${day}`;
}

export const MAX_NEW_CLIENT_NAMES_PER_DAY = 64;

/**
 * @typedef {{ today: Iterable<string>, earlier: Iterable<string> }} SeenNames
 */

/**
 * @param {string} name
 * @param {SeenNames} seen
 */
export function hasRoomForName(name, { today, earlier }) {
  const known = new Set(earlier);
  const newToday = new Set([...today].filter((seen) => !known.has(seen)));
  return known.has(name) || newToday.has(name) || newToday.size < MAX_NEW_CLIENT_NAMES_PER_DAY;
}

/**
 * @param {string} day
 * @param {string} [version]
 */
export function unverifiedKeyFor(day, version = KEY_VERSION) {
  return `hits:${version}:unverified:${day}`;
}

export const SIGNATURE_AGENT_FORMS = Object.freeze([
  'string',
  'member',
  'member-directory',
  'member-jwks-uri',
  'member-cimd',
  'member-other',
  'unparsed',
]);

const FORMS = new Set(SIGNATURE_AGENT_FORMS);

export const UNVERIFIED_NAMED_WITHIN_DAYS = 7;

export const MAX_UNVERIFIED_HOST_LENGTH = 64;

export const NO_HOST = 'no-host';

/**
 * @param {unknown} host
 */
export function isNameableUnverifiedHost(host) {
  return (
    typeof host === 'string' &&
    host !== OTHER_SIGNER_HOST &&
    host.length <= MAX_UNVERIFIED_HOST_LENGTH &&
    isSignerHost(host)
  );
}

/**
 * @param {string | null | undefined} host
 * @param {{ knownSigner?: boolean, verifiedHosts: Iterable<string> | null }} context
 * @returns {string}
 */
export function unverifiedHostField(host, { knownSigner = false, verifiedHosts }) {
  if (!isNameableUnverifiedHost(host)) return NO_HOST;
  if (knownSigner) return host;
  if (verifiedHosts === null) return OTHER_SIGNER_HOST;
  return new Set(verifiedHosts).has(host) ? host : OTHER_SIGNER_HOST;
}

/**
 * @param {string} field
 * @returns {{ hour: string, host: string, form: string } | null}
 */
export function parseUnverifiedField(field) {
  const parts = field.split(FIELD_DELIMITER);
  if (parts.length !== 3) return null;
  const [hour, host, form] = parts;
  if (!/^\d{2}$/.test(hour) || !FORMS.has(form)) return null;
  if (host !== NO_HOST && host !== OTHER_SIGNER_HOST && !isNameableUnverifiedHost(host)) return null;
  return { hour, host, form };
}

/**
 * @param {{ host: string, form: string, now?: Date }} unverified
 * @returns {{ key: string, field: string, command: string[] }}
 */
export function unverifiedKeys({ host, form, now = new Date() }) {
  const countedForm = FORMS.has(form) ? form : 'unparsed';
  const key = unverifiedKeyFor(counterDay(now));
  const field = [counterHour(now), host, countedForm].join(FIELD_DELIMITER);
  return { key, field, command: ['HINCRBY', key, field, '1'] };
}

/**
 * @param {string} day
 * @param {string} [version]
 */
export function mcpKeyFor(day, version = KEY_VERSION) {
  return `hits:${version}:mcp:${day}`;
}

export const MCP_METHODS = Object.freeze(['initialize', 'tools/list', 'tools/call', 'server/discover']);

export const OTHER_MCP_METHOD = 'other-method';

const MCP_CLIENT_INFO_META_KEY = 'io.modelcontextprotocol/clientInfo';

const MCP_PROTOCOL_VERSION_META_KEY = 'io.modelcontextprotocol/protocolVersion';

const COUNTED_MCP_METHODS = new Set([...MCP_METHODS, OTHER_MCP_METHOD]);

export const MAX_MCP_CLIENTS_PER_DAY = 16;

export const MAX_MCP_VERSIONS_PER_DAY = 16;

export const OTHER_MCP_CLIENT = 'other-client';

export const OTHER_MCP_VERSION = 'other-version';

export const UNNAMED_MCP_CLIENT = 'unnamed';

export const UNSTATED_MCP_VERSION = 'unstated';

const MAX_MCP_CLIENT_NAME_LENGTH = 64;

const MCP_CLIENT_NAME_SHAPE = /^[a-z0-9 ._\-/+@:()]{1,64}$/;

const MCP_VERSION_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

/**
 * @param {unknown} raw
 * @returns {string}
 */
export function cleanMcpClientName(raw) {
  if (typeof raw !== 'string') return UNNAMED_MCP_CLIENT;
  const cleaned = raw
    .toLowerCase()
    .slice(0, MAX_MCP_CLIENT_NAME_LENGTH)
    .replace(/[^a-z0-9 ._\-/+@:()]/g, '_')
    .trim();
  return cleaned || UNNAMED_MCP_CLIENT;
}

/**
 * @param {unknown} raw
 * @returns {string}
 */
export function cleanMcpProtocolVersion(raw) {
  return typeof raw === 'string' && MCP_VERSION_SHAPE.test(raw) ? raw : UNSTATED_MCP_VERSION;
}

/**
 * @param {unknown} body
 * @returns {{ method: string, clientName: string | null, protocolVersion: string | null }}
 */
export function mcpFactsFrom(body) {
  const message = body && typeof body === 'object' && !Array.isArray(body) ? /** @type {any} */ (body) : null;
  const method = typeof message?.method === 'string' && MCP_METHODS.includes(message.method) ? message.method : OTHER_MCP_METHOD;
  const params = message?.params && typeof message.params === 'object' && !Array.isArray(message.params) ? message.params : {};
  if (method === 'initialize') {
    const info = params.clientInfo && typeof params.clientInfo === 'object' ? params.clientInfo : {};
    return {
      method,
      clientName: cleanMcpClientName(info.name),
      protocolVersion: cleanMcpProtocolVersion(params.protocolVersion),
    };
  }
  const meta = params._meta && typeof params._meta === 'object' && !Array.isArray(params._meta) ? params._meta : {};
  const envelopeInfo = meta[MCP_CLIENT_INFO_META_KEY];
  const envelopeVersion = meta[MCP_PROTOCOL_VERSION_META_KEY];
  if (envelopeInfo === undefined && envelopeVersion === undefined) return { method, clientName: null, protocolVersion: null };
  const info = envelopeInfo && typeof envelopeInfo === 'object' ? envelopeInfo : {};
  return {
    method,
    clientName: cleanMcpClientName(info.name),
    protocolVersion: cleanMcpProtocolVersion(envelopeVersion),
  };
}

/**
 * @param {string} field
 * @returns {{ hour: string, kind: 'method', method: string, self?: true } | { hour: string, kind: 'client', name: string, protocolVersion: string, self?: true } | null}
 */
export function parseMcpField(field) {
  const parts = field.split(FIELD_DELIMITER);
  const [hour, kind] = parts;
  if (!/^\d{2}$/.test(hour ?? '')) return null;
  if (kind === 'method' && (parts.length === 3 || (parts.length === 4 && parts[3] === SELF_AUDIT_TAG))) {
    return COUNTED_MCP_METHODS.has(parts[2])
      ? { hour, kind, method: parts[2], ...(parts.length === 4 ? { self: true } : {}) }
      : null;
  }
  if (kind === 'client' && (parts.length === 4 || (parts.length === 5 && parts[4] === SELF_AUDIT_TAG))) {
    const [, , name, protocolVersion] = parts;
    if (!MCP_CLIENT_NAME_SHAPE.test(name) || name !== name.trim() || !MCP_VERSION_SHAPE.test(protocolVersion)) return null;
    return { hour, kind, name, protocolVersion, ...(parts.length === 5 ? { self: true } : {}) };
  }
  return null;
}

/**
 * @param {string[]} fields
 * @returns {{ names: Set<string>, versions: Set<string> }}
 */
export function mcpNamedFrom(fields) {
  const names = new Set();
  const versions = new Set();
  for (const field of fields ?? []) {
    const parsed = parseMcpField(String(field));
    if (parsed?.kind !== 'client') continue;
    if (parsed.name !== OTHER_MCP_CLIENT && parsed.name !== UNNAMED_MCP_CLIENT) names.add(parsed.name);
    if (parsed.protocolVersion !== OTHER_MCP_VERSION && parsed.protocolVersion !== UNSTATED_MCP_VERSION) {
      versions.add(parsed.protocolVersion);
    }
  }
  return { names, versions };
}

/**
 * @param {{ clientName: string, protocolVersion: string }} facts
 * @param {{ names: Iterable<string>, versions: Iterable<string> }} seen
 * @returns {{ name: string, protocolVersion: string }}
 */
export function mcpClientField({ clientName, protocolVersion }, { names, versions }) {
  const seenNames = new Set(names);
  const seenVersions = new Set(versions);
  for (const bucket of [OTHER_MCP_CLIENT, UNNAMED_MCP_CLIENT]) seenNames.delete(bucket);
  for (const bucket of [OTHER_MCP_VERSION, UNSTATED_MCP_VERSION]) seenVersions.delete(bucket);
  const nameFixed = clientName === UNNAMED_MCP_CLIENT || clientName === OTHER_MCP_CLIENT;
  const versionFixed = protocolVersion === UNSTATED_MCP_VERSION || protocolVersion === OTHER_MCP_VERSION;
  return {
    name: nameFixed || seenNames.has(clientName) || seenNames.size < MAX_MCP_CLIENTS_PER_DAY ? clientName : OTHER_MCP_CLIENT,
    protocolVersion:
      versionFixed || seenVersions.has(protocolVersion) || seenVersions.size < MAX_MCP_VERSIONS_PER_DAY
        ? protocolVersion
        : OTHER_MCP_VERSION,
  };
}

/**
 * @param {{ method: string, clientName: string | null, protocolVersion: string | null }} facts
 * @param {{ names: Iterable<string>, versions: Iterable<string> }} seen
 * @param {Date} [now]
 * @param {{ selfAudit?: boolean }} [options]
 * @returns {{ day: string, methodField: string, clientField: string | null, commands: string[][] }}
 */
export function mcpCensusKeys(facts, seen, now = new Date(), { selfAudit = false } = {}) {
  const day = counterDay(now);
  const hour = counterHour(now);
  const key = mcpKeyFor(day);
  const suffix = selfAudit ? [SELF_AUDIT_TAG] : [];
  const methodField = [hour, 'method', facts.method, ...suffix].join(FIELD_DELIMITER);
  const counted =
    facts.clientName !== null && facts.protocolVersion !== null
      ? mcpClientField({ clientName: facts.clientName, protocolVersion: facts.protocolVersion }, seen)
      : null;
  const clientField = counted
    ? [hour, 'client', counted.name, counted.protocolVersion, ...suffix].join(FIELD_DELIMITER)
    : null;

  const commands = [['HINCRBY', key, methodField, '1']];
  if (clientField) commands.push(['HINCRBY', key, clientField, '1']);
  commands.push(['SADD', DAYS_KEY, day]);
  return { day, methodField, clientField, commands };
}

const DAY_FIELD_PARTS = Object.freeze({ v1: 4, v2: 5 });
const MONTH_FIELD_PARTS = Object.freeze({ v1: 3, v2: 4 });

/**
 * @param {string} field
 * @param {string} [version]
 * @returns {{ hour: string, event: string, family: string, path: string, verification: string } | null}
 */
export function parseHitField(field, version = KEY_VERSION) {
  const parts = field.split(FIELD_DELIMITER);
  if (parts.length !== DAY_FIELD_PARTS[version]) return null;
  const [hour, event, family, path, storedState = NO_VERIFICATION] = parts;
  const verification = currentState(storedState);
  if (!/^\d{2}$/.test(hour) || !EVENTS.includes(event) || !family || !path) return null;
  if (!isVerificationState(verification)) return null;
  return { hour, event, family, path, verification };
}

/**
 * @param {{ event: string, family: string, path: string, verification?: string }} row
 * @param {string} [version]
 * @returns {string}
 */
export function monthFieldFor({ event, family, path, verification = NO_VERIFICATION }, version = KEY_VERSION) {
  const parts = version === LEGACY_KEY_VERSION ? [event, family, path] : [event, family, path, verification];
  return parts.join(FIELD_DELIMITER);
}

/**
 * @param {string} field
 * @param {string} [version]
 * @returns {{ event: string, family: string, path: string, verification: string } | null}
 */
export function parseMonthField(field, version = KEY_VERSION) {
  const parts = field.split(FIELD_DELIMITER);
  if (parts.length !== MONTH_FIELD_PARTS[version]) return null;
  const [event, family, path, storedState = NO_VERIFICATION] = parts;
  const verification = currentState(storedState);
  if (!EVENTS.includes(event) || !family || !path) return null;
  if (!isVerificationState(verification)) return null;
  return { event, family, path, verification };
}

/**
 * @param {{ event: string, path: string, ua?: string | null, family?: string, verification?: string, signerHost?: string | null, seenSignerHosts?: Iterable<string>, seenNames?: SeenNames | null, now?: Date }} hit
 * @returns {{ day: string, hour: string, event: string, family: string, path: string, verification: string, field: string, signerHost: string | null, signerField: string | null, dayKey: string, daysKey: string, signersKey: string, commands: string[][] }}
 */
export function hitKeys({ event, path, ua, family, verification, signerHost = null, seenSignerHosts = [], seenNames = { today: [], earlier: [] }, now = new Date() }) {
  if (!EVENTS.includes(event)) throw new Error(`unknown event class: ${event}`);
  const day = counterDay(now);
  const hour = counterHour(now);
  const state = verification && isVerificationState(verification) ? verification : NO_VERIFICATION;
  const countedPath = counterPath(event, path);
  const countedHost = signerHostField(signerHost, seenSignerHosts);
  const signerField = countedHost ? [hour, countedHost].join(FIELD_DELIMITER) : null;
  const statedFamily = isCountedFamily(family) ? family : classifyClient(ua);
  const hasRoom = seenNames !== null && hasRoomForName(statedFamily, seenNames);
  const newName = isClientName(statedFamily) && hasRoom ? statedFamily : null;
  const familyFromUa = isClientName(statedFamily) ? (newName ?? unnamedFamilyFor(ua)) : statedFamily;
  const countedFamily = countedHost && countedHost !== OTHER_SIGNER_HOST ? countedHost : familyFromUa;
  const field = [hour, event, countedFamily, countedPath, state].join(FIELD_DELIMITER);

  const dayKey = dayKeyFor(day);
  const daysKey = DAYS_KEY;
  const signersKey = signersKeyFor(day);

  const commands = [
    ['HINCRBY', dayKey, field, '1'],
    ['SADD', daysKey, day],
  ];
  if (signerField) commands.push(['HINCRBY', signersKey, signerField, '1']);
  if (countedFamily === newName) commands.push(['SADD', clientNamesKeyFor(day), countedFamily]);

  return {
    day,
    hour,
    event,
    family: countedFamily,
    path: countedPath,
    verification: state,
    field,
    signerHost: countedHost,
    signerField,
    dayKey,
    daysKey,
    signersKey,
    commands,
  };
}

/**
 * @param {Record<string, string | undefined>} env
 */
export function readStoreConfig(env) {
  const url = env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL;
  const token = env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN;
  if (!url || !token) return null;
  return { url: url.replace(/\/+$/, ''), token };
}

const STORE_TIMEOUT_MS = 1500;

/**
 * @typedef {{ form: string, host: string | null, knownSigner?: boolean }} UnverifiedSignature
 */

const DAILY_CAP_REACHED = Object.freeze({ ok: false, reason: 'daily-cap' });

/**
 * @param {{ event: string, path: string, ua?: string | null, now?: Date, identity?: { family?: string, verification?: string, signerHost?: string | null, unverified?: UnverifiedSignature | null } | Promise<{ family?: string, verification?: string, signerHost?: string | null, unverified?: UnverifiedSignature | null }>, env?: Record<string, string | undefined>, fetchImpl?: typeof fetch }} hit
 * @returns {Promise<{ ok: boolean, reason?: string, field?: string, day?: string, signerField?: string | null, unverifiedField?: string }>}
 */
export async function recordHit({ event, path, ua, now, identity, env = process.env, fetchImpl = fetch }) {
  let keys;
  try {
    if (!EVENTS.includes(event)) return { ok: false, reason: 'unknown-event' };
    const { family, verification, signerHost = null, unverified = null } = await settleIdentity(identity);
    const countedFamily = isCountedFamily(family) ? family : classifyClient(ua);
    const notABot = event === 'page' && verification !== 'signed' && !isPageClient(countedFamily);

    if (notABot && !unverified) {
      return { ok: false, reason: 'not-a-bot' };
    }

    const store = readStoreConfig(env);
    if (!store) return { ok: false, reason: 'no-store' };

    const at = now ?? new Date();
    if (visitsBudgetFor(fetchImpl).isSpent(counterDay(at))) return DAILY_CAP_REACHED;
    const failed = unverified ? await unverifiedCommand(store, unverified, at, fetchImpl) : null;

    if (notABot && failed) {
      const response = await sendCounts(store, [failed.command, ['SADD', DAYS_KEY, counterDay(at)]], at, fetchImpl);
      return { ok: false, reason: response.ok ? 'not-a-bot' : `status-${response.status}`, unverifiedField: failed.field };
    }

    const seenSignerHosts = isSignerHost(signerHost) ? await readSignerHosts(store, counterDay(at), fetchImpl) : null;
    const needsNames = isClientName(countedFamily);
    keys = hitKeys({
      event,
      path,
      ua,
      family: countedFamily,
      verification,
      signerHost: seenSignerHosts ? signerHost : null,
      seenSignerHosts: seenSignerHosts ?? [],
      seenNames: needsNames ? await readClientNames(store, at, fetchImpl) : undefined,
      now: at,
    });

    const commands = failed ? [...keys.commands, failed.command] : keys.commands;
    const response = await sendCounts(store, commands, at, fetchImpl);
    const unverifiedField = failed?.field;

    if (!response.ok) {
      return { ok: false, reason: `status-${response.status}`, field: keys.field, day: keys.day, signerField: keys.signerField, unverifiedField };
    }
    return { ok: true, field: keys.field, day: keys.day, signerField: keys.signerField, unverifiedField };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.name : 'error', field: keys?.field };
  }
}

/**
 * @param {{ url: string, token: string }} store
 * @param {UnverifiedSignature} unverified
 * @param {Date} at
 * @param {typeof fetch} fetchImpl
 */
async function unverifiedCommand(store, unverified, at, fetchImpl) {
  const { form, host, knownSigner = false } = unverified;
  const needsRead = isNameableUnverifiedHost(host) && !knownSigner;
  const verifiedHosts = needsRead ? await readRecentSignerHosts(store, at, fetchImpl) : [];
  return unverifiedKeys({ host: unverifiedHostField(host, { knownSigner, verifiedHosts }), form, now: at });
}

/**
 * @param {Date} at
 * @returns {string[]}
 */
export function lastSevenDays(at) {
  return Array.from({ length: UNVERIFIED_NAMED_WITHIN_DAYS }, (_, back) => counterDay(new Date(at.getTime() - back * 24 * 60 * 60 * 1000)));
}

/**
 * @param {{ url: string, token: string }} store
 * @param {Date} at
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<Set<string> | null>}
 */
async function readRecentSignerHosts(store, at, fetchImpl) {
  try {
    const response = await pipeline(
      store,
      lastSevenDays(at).map((day) => ['HKEYS', signersKeyFor(day)]),
      fetchImpl
    );
    if (!response.ok) return null;
    const payload = await response.json();
    if (!Array.isArray(payload)) return null;
    const results = payload.map((entry) => entry?.result);
    if (!results.every(Array.isArray)) return null;
    return new Set(results.flatMap((fields) => [...signerHostsFrom(fields)]));
  } catch {
    return null;
  }
}

function pipeline(store, commands, fetchImpl) {
  visitsBudgetFor(fetchImpl).owe(commands.length);
  return post(store, commands, fetchImpl);
}

function post(store, commands, fetchImpl) {
  return fetchImpl(`${store.url}/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${store.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(commands),
    signal: AbortSignal.timeout(STORE_TIMEOUT_MS),
  });
}

/**
 * @param {Response} response
 * @param {number} index
 * @returns {Promise<unknown>}
 */
async function resultAt(response, index) {
  try {
    return (await response.json())?.[index]?.result;
  } catch {
    return undefined;
  }
}

/**
 * @param {string[]} command
 */
const listsTheDay = ([name, key]) => name === 'SADD' && key === DAYS_KEY;

/**
 * @param {{ url: string, token: string }} store
 * @param {string[][]} commands
 * @param {Date} at
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<Response>}
 */
async function sendCounts(store, commands, at, fetchImpl) {
  const budget = visitsBudgetFor(fetchImpl);
  const day = counterDay(at);
  const counts = budget.hasCharged(day) ? commands.filter((command) => !listsTheDay(command)) : commands;
  budget.owe(counts.length);
  const bill = budget.bill(day);
  let charged;
  try {
    const response = await post(store, [...counts, ...bill.commands], fetchImpl);
    if (response.ok) charged = await resultAt(response, counts.length);
    return response;
  } finally {
    bill.settle(charged);
  }
}

/**
 * @param {{ url: string, token: string }} store
 * @param {string} day
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<Set<string> | null>}
 */
async function readSignerHosts(store, day, fetchImpl) {
  const fields = await readFieldNames(store, signersKeyFor(day), fetchImpl);
  return fields && signerHostsFrom(fields);
}

/**
 * @param {{ url: string, token: string }} store
 * @param {Date} at
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<SeenNames | null>}
 */
async function readClientNames(store, at, fetchImpl) {
  try {
    const [todayKey, ...earlierKeys] = lastSevenDays(at).map((day) => clientNamesKeyFor(day));
    const response = await pipeline(store, [['SMEMBERS', todayKey], ['SUNION', ...earlierKeys]], fetchImpl);
    if (!response.ok) return null;
    const payload = await response.json();
    if (!Array.isArray(payload) || !payload.every((entry) => Array.isArray(entry?.result))) return null;
    const [today, earlier] = payload.map(({ result }) => result.map(String));
    return { today, earlier };
  } catch {
    return null;
  }
}

/**
 * @param {{ url: string, token: string }} store
 * @param {string} key
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<string[] | null>}
 */
async function readFieldNames(store, key, fetchImpl) {
  try {
    const response = await pipeline(store, [['HKEYS', key]], fetchImpl);
    if (!response.ok) return null;
    const payload = await response.json();
    const fields = Array.isArray(payload) ? payload[0]?.result : null;
    return Array.isArray(fields) ? fields : null;
  } catch {
    return null;
  }
}

/**
 * @param {{ body: unknown, selfAudit?: boolean, now?: Date, env?: Record<string, string | undefined>, fetchImpl?: typeof fetch }} request
 * @returns {Promise<{ ok: boolean, reason?: string, methodField?: string, clientField?: string | null }>}
 */
export async function recordMcpRequest({ body, selfAudit = false, now, env = process.env, fetchImpl = fetch }) {
  try {
    const store = readStoreConfig(env);
    if (!store) return { ok: false, reason: 'no-store' };

    const facts = mcpFactsFrom(body);
    const at = now ?? new Date();
    if (visitsBudgetFor(fetchImpl).isSpent(counterDay(at))) return DAILY_CAP_REACHED;
    const seen = facts.clientName === null ? null : await readMcpNamed(store, counterDay(at), fetchImpl);
    const keys = mcpCensusKeys(
      seen ? facts : { ...facts, clientName: null, protocolVersion: null },
      seen ?? { names: [], versions: [] },
      at,
      { selfAudit }
    );

    const response = await sendCounts(store, keys.commands, at, fetchImpl);
    if (!response.ok) return { ok: false, reason: `status-${response.status}`, methodField: keys.methodField, clientField: keys.clientField };
    return { ok: true, methodField: keys.methodField, clientField: keys.clientField };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.name : 'error' };
  }
}

/**
 * @param {{ url: string, token: string }} store
 * @param {string} day
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<{ names: Set<string>, versions: Set<string> } | null>}
 */
async function readMcpNamed(store, day, fetchImpl) {
  try {
    const response = await pipeline(store, [['HKEYS', mcpKeyFor(day)]], fetchImpl);
    if (!response.ok) return null;
    const payload = await response.json();
    const fields = Array.isArray(payload) ? payload[0]?.result : null;
    if (!Array.isArray(fields)) return null;
    return mcpNamedFrom(fields);
  } catch {
    return null;
  }
}

/**
 * @param {string} day
 * @param {string} [version]
 */
export function a2aKeyFor(day, version = KEY_VERSION) {
  return `hits:${version}:a2a:${day}`;
}

export const A2A_METHODS_COUNTED = Object.freeze(['SendMessage', 'SendStreamingMessage', 'GetTask', 'CancelTask']);

const A2A_SEND_METHODS = Object.freeze(['SendMessage', 'SendStreamingMessage']);

const A2A_LEGACY_METHODS = Object.freeze({
  'message/send': 'SendMessage',
  'tasks/get': 'GetTask',
  'tasks/cancel': 'CancelTask',
});

export const OTHER_A2A_METHOD = 'other-method';

export const UNPARSED_A2A_METHOD = 'unparsed';

export const A2A_METHOD_VALUES = Object.freeze([...A2A_METHODS_COUNTED, OTHER_A2A_METHOD, UNPARSED_A2A_METHOD]);

export const A2A_SKILLS_COUNTED = Object.freeze(['consult-on-a-site', 'audit-a-site', 'ask-about-site']);

export const NO_A2A_SKILL = 'none';

export const A2A_SKILL_VALUES = Object.freeze([...A2A_SKILLS_COUNTED, NO_A2A_SKILL]);

export const A2A_TIERS_COUNTED = Object.freeze(['fast', 'deep']);

export const NO_A2A_TIER = 'none';

export const A2A_TIER_VALUES = Object.freeze([...A2A_TIERS_COUNTED, NO_A2A_TIER]);

/**
 * @param {unknown} body
 * @param {(params: any) => ({ skill?: unknown, tier?: unknown } | null)} routeFor
 * @returns {{ method: string, skill: string, tier: string }}
 */
export function a2aFactsFrom(body, routeFor) {
  if (body === undefined) return { method: UNPARSED_A2A_METHOD, skill: NO_A2A_SKILL, tier: NO_A2A_TIER };
  const message = body && typeof body === 'object' && !Array.isArray(body) ? /** @type {any} */ (body) : null;
  const raw = typeof message?.method === 'string' ? message.method : '';
  const method = A2A_METHODS_COUNTED.includes(raw) ? raw : (A2A_LEGACY_METHODS[/** @type {keyof typeof A2A_LEGACY_METHODS} */ (raw)] ?? OTHER_A2A_METHOD);
  const facts = { method, skill: NO_A2A_SKILL, tier: NO_A2A_TIER };
  if (!A2A_SEND_METHODS.includes(method)) return facts;
  try {
    const params = message.params && typeof message.params === 'object' && !Array.isArray(message.params) ? message.params : null;
    const route = params ? routeFor(params) : null;
    if (route && typeof route.skill === 'string' && A2A_SKILLS_COUNTED.includes(route.skill)) {
      facts.skill = route.skill;
      if (typeof route.tier === 'string' && A2A_TIERS_COUNTED.includes(route.tier)) facts.tier = route.tier;
    }
  } catch {
    return facts;
  }
  return facts;
}

/**
 * @param {string} field
 * @returns {{ hour: string, kind: 'method' | 'skill' | 'tier', value: string, self?: true } | null}
 */
export function parseA2aField(field) {
  const parts = field.split(FIELD_DELIMITER);
  const [hour, kind, value] = parts;
  const isValidLen = parts.length === 3 || (parts.length === 4 && parts[3] === SELF_AUDIT_TAG);
  if (!isValidLen || !/^\d{2}$/.test(hour ?? '')) return null;
  const allowed = { method: A2A_METHOD_VALUES, skill: A2A_SKILL_VALUES, tier: A2A_TIER_VALUES }[/** @type {'method'} */ (kind)];
  if (!allowed || !allowed.includes(value)) return null;
  return { hour, kind: /** @type {'method' | 'skill' | 'tier'} */ (kind), value, ...(parts.length === 4 ? { self: true } : {}) };
}

/**
 * @param {{ method: string, skill: string, tier: string }} facts
 * @param {Date} [now]
 * @param {{ selfAudit?: boolean }} [options]
 */
export function a2aCensusKeys(facts, now = new Date(), { selfAudit = false } = {}) {
  const day = counterDay(now);
  const hour = counterHour(now);
  const key = a2aKeyFor(day);
  const suffix = selfAudit ? [SELF_AUDIT_TAG] : [];
  const fields = [
    [hour, 'method', facts.method, ...suffix].join(FIELD_DELIMITER),
    [hour, 'skill', facts.skill, ...suffix].join(FIELD_DELIMITER),
    [hour, 'tier', facts.tier, ...suffix].join(FIELD_DELIMITER),
  ];
  const commands = fields.map((field) => ['HINCRBY', key, field, '1']);
  commands.push(['SADD', DAYS_KEY, day]);
  return { day, fields, commands };
}

/**
 * @param {{ facts: { method: string, skill: string, tier: string }, selfAudit?: boolean, now?: Date, env?: Record<string, string | undefined>, fetchImpl?: typeof fetch }} request
 * @returns {Promise<{ ok: boolean, reason?: string, fields?: string[] }>}
 */
export async function recordA2aRequest({ facts, selfAudit = false, now, env = process.env, fetchImpl = fetch }) {
  try {
    const store = readStoreConfig(env);
    if (!store) return { ok: false, reason: 'no-store' };
    if (
      !A2A_METHOD_VALUES.includes(facts?.method) ||
      !A2A_SKILL_VALUES.includes(facts?.skill) ||
      !A2A_TIER_VALUES.includes(facts?.tier)
    ) {
      return { ok: false, reason: 'unlisted-fact' };
    }
    const at = now ?? new Date();
    if (visitsBudgetFor(fetchImpl).isSpent(counterDay(at))) return DAILY_CAP_REACHED;
    const keys = a2aCensusKeys(facts, at, { selfAudit });
    const response = await sendCounts(store, keys.commands, at, fetchImpl);
    if (!response.ok) return { ok: false, reason: `status-${response.status}`, fields: keys.fields };
    return { ok: true, fields: keys.fields };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.name : 'error' };
  }
}

async function settleIdentity(identity) {
  try {
    const settled = await identity;
    return settled && typeof settled === 'object' ? settled : {};
  } catch {
    return {};
  }
}
