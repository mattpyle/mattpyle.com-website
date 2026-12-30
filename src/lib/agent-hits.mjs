import { AGENT_SURFACE_PATHS, WELL_KNOWN_SURFACE_PATHS } from './agent-surfaces.mjs';
import { PAGE_PATHS } from '../data/page-paths.mjs';

export const KEY_VERSION = 'v2';

export const LEGACY_KEY_VERSION = 'v1';

export const KEY_VERSIONS = Object.freeze([LEGACY_KEY_VERSION, KEY_VERSION]);

export const SELF_REPORTED = 'self-reported';

export const VERIFICATION_STATES = Object.freeze(['signed', 'ip-verified', SELF_REPORTED]);

const LEGACY_SELF_REPORTED = 'claimed';

/** @param {string} state */
function currentState(state) {
  return state === LEGACY_SELF_REPORTED ? SELF_REPORTED : state;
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

const BOT_WORDS = /bot\b|crawler|spider|slurp|scrap|fetcher|feed|monitor|http-client/i;

export const CLIENT_FAMILIES = [
  { family: 'gptbot', match: /gptbot/i },
  { family: 'chatgpt-user', match: /chatgpt-user/i },
  { family: 'oai-searchbot', match: /oai-searchbot/i },
  { family: 'claudebot', match: /claudebot/i },
  { family: 'claude-user', match: /claude-user/i },
  { family: 'claude-searchbot', match: /claude-searchbot/i },
  { family: 'anthropic-ai', match: /anthropic-ai/i },
  { family: 'perplexitybot', match: /perplexitybot/i },
  { family: 'perplexity-user', match: /perplexity-user/i },
  { family: 'google-agent', match: /google-agent/i },
  { family: 'google-extended', match: /google-extended/i },
  { family: 'googleother', match: /googleother/i },
  { family: 'googlebot', match: /googlebot/i },
  { family: 'bingbot', match: /bingbot/i },
  { family: 'ccbot', match: /ccbot/i },
  { family: 'bytespider', match: /bytespider/i },
  { family: 'meta-external', match: /meta-external/i },
  { family: 'applebot-extended', match: /applebot-extended/i },
  { family: 'applebot', match: /applebot/i },
  { family: 'cohere-ai', match: /cohere-ai/i },
  { family: 'amazonbot', match: /amazonbot/i },

  { family: 'chatgpt-agent', match: null },

  { family: 'steward-audit', match: /^steward-audit\//i },
  { family: 'argus', match: /\bargus site inspector\b/i },
  { family: 'audit-consultant', match: /^audit-consultant\//i },

  { family: 'curl', match: /^curl\//i },
  { family: 'wget', match: /^wget\//i },
  { family: 'python', match: /python-requests|python-httpx|aiohttp|httpx|^python\//i },
  { family: 'node', match: /^node(\.js)?[/ ]|undici|^got\/|axios/i },
  { family: 'go', match: /^go-http-client\//i },

  { family: UNNAMED_BOT_FAMILY, match: BOT_WORDS },

  { family: 'browser', match: /mozilla\/5\.0.*\b(chrome|safari|firefox|edg|opr|trident)\//i },
];

export const FALLBACK_FAMILY = 'other';
export const ABSENT_FAMILY = 'none';
export const SELF_AUDIT_FAMILIES = Object.freeze(/** @type {const} */ (['steward-audit', 'argus', 'audit-consultant']));
export const SELF_AUDIT_TAG = 'self';

/**
 * @param {string | null | undefined} ua
 * @returns {string}
 */
export function classifyClient(ua) {
  if (!ua || !ua.trim()) return ABSENT_FAMILY;
  const found = CLIENT_FAMILIES.find(({ match }) => match?.test(ua));
  return found ? found.family : FALLBACK_FAMILY;
}

const SELF_AUDITORS = new Set(/** @type {readonly string[]} */ (SELF_AUDIT_FAMILIES));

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

export function knownFamilies() {
  return [...CLIENT_FAMILIES.map(({ family }) => family), FALLBACK_FAMILY, ABSENT_FAMILY];
}

const KNOWN_FAMILIES = new Set(knownFamilies());

export function isKnownFamily(family) {
  return KNOWN_FAMILIES.has(family);
}

const HUMAN_FAMILY = 'browser';

export const PAGE_CLIENT_FAMILIES = CLIENT_FAMILIES.map(({ family }) => family).filter(
  (family) => family !== HUMAN_FAMILY
);

const PAGE_CLIENTS = new Set(PAGE_CLIENT_FAMILIES);

/**
 * @param {string} family
 */
export function isPageClient(family) {
  return PAGE_CLIENTS.has(family);
}

const BROWSER_TOKENS = new Set([
  'mozilla', 'applewebkit', 'chrome', 'chromium', 'headlesschrome', 'crios', 'safari', 'version', 'mobile',
  'gecko', 'firefox', 'fxios', 'edg', 'edga', 'edgios', 'opr', 'trident', 'khtml', 'compatible',
]);

const GENERIC_BOT_WORDS = new Set(['bot', 'robot', 'crawler', 'webcrawler', 'spider', 'scraper', 'fetcher', 'feed', 'monitor', 'http-client']);

const CONTACT_DETAILS = /https?:\/\/\S+|\S+@\S+/gi;

const PRODUCT_TOKEN = /(?<![a-z0-9._-])([a-z][a-z0-9._-]{1,39})(?![a-z0-9._-])(\/v?\d)?/gi;

const BOT_NAME_SHAPE = /^[a-z][a-z0-9_-]{1,39}$/;

/**
 * @param {unknown} name
 * @returns {name is string}
 */
export function isBotName(name) {
  return typeof name === 'string' && BOT_NAME_SHAPE.test(name) && !isKnownFamily(name);
}

/**
 * @param {string | null | undefined} ua
 * @returns {string | null}
 */
export function botNameFrom(ua) {
  if (!ua) return null;
  const tokens = [...ua.replace(CONTACT_DETAILS, ' ').matchAll(PRODUCT_TOKEN)]
    .map(([, name, version]) => ({ name: name.toLowerCase(), versioned: Boolean(version) }))
    .filter(({ name }) => !BROWSER_TOKENS.has(name) && !GENERIC_BOT_WORDS.has(name));
  const token =
    tokens.find(({ name, versioned }) => versioned && BOT_WORDS.test(name)) ??
    tokens.find(({ versioned }) => versioned) ??
    tokens.find(({ name }) => BOT_WORDS.test(name));
  const name = token?.name.replaceAll('.', '-').replace(/[-_]+$/, '');
  return isBotName(name) ? name : null;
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

/** @param {string} [version] */
export function totalKeyFor(version = KEY_VERSION) {
  return `hits:${version}:total`;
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
export const TOTAL_KEY = totalKeyFor();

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
export function botNamesKeyFor(day, version = KEY_VERSION) {
  return `hits:${version}:bots:${day}`;
}

export const MAX_BOT_NAMES_PER_DAY = 32;

/**
 * @param {string} field
 * @returns {{ hour: string, event: string, name: string, path: string } | null}
 */
export function parseBotNameField(field) {
  const parts = field.split(FIELD_DELIMITER);
  if (parts.length !== 4) return null;
  const [hour, event, name, path] = parts;
  if (!/^\d{2}$/.test(hour) || !EVENTS.includes(event) || !isBotName(name) || !path) return null;
  return { hour, event, name, path };
}

/** @param {string[]} fields */
export function botNamesFrom(fields) {
  return new Set(fields.flatMap((field) => parseBotNameField(String(field))?.name ?? []));
}

/**
 * @param {string | null} name
 * @param {Iterable<string>} seenNames
 * @returns {string | null}
 */
export function countedBotName(name, seenNames) {
  if (!isBotName(name)) return null;
  const seen = new Set(seenNames);
  return seen.has(name) || seen.size < MAX_BOT_NAMES_PER_DAY ? name : null;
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
 * @param {{ event: string, path: string, ua?: string | null, family?: string, verification?: string, signerHost?: string | null, seenSignerHosts?: Iterable<string>, botName?: string | null, seenBotNames?: Iterable<string>, now?: Date }} hit
 * @returns {{ day: string, hour: string, event: string, family: string, path: string, verification: string, field: string, signerHost: string | null, signerField: string | null, botNameField: string | null, dayKey: string, daysKey: string, totalKey: string, signersKey: string, commands: string[][] }}
 */
export function hitKeys({ event, path, ua, family, verification, signerHost = null, seenSignerHosts = [], botName = null, seenBotNames = [], now = new Date() }) {
  if (!EVENTS.includes(event)) throw new Error(`unknown event class: ${event}`);
  const day = counterDay(now);
  const hour = counterHour(now);
  const countedFamily = family && isKnownFamily(family) ? family : classifyClient(ua);
  const state = verification && isVerificationState(verification) ? verification : NO_VERIFICATION;
  const countedPath = counterPath(event, path);
  const field = [hour, event, countedFamily, countedPath, state].join(FIELD_DELIMITER);
  const countedHost = signerHostField(signerHost, seenSignerHosts);
  const signerField = countedHost ? [hour, countedHost].join(FIELD_DELIMITER) : null;
  const countedName = countedBotName(botName, seenBotNames);
  const botNameField = countedName ? [hour, event, countedName, countedPath].join(FIELD_DELIMITER) : null;

  const dayKey = dayKeyFor(day);
  const daysKey = DAYS_KEY;
  const totalKey = TOTAL_KEY;
  const signersKey = signersKeyFor(day);

  const commands = [
    ['HINCRBY', dayKey, field, '1'],
    ['SADD', daysKey, day],
    ['INCR', totalKey],
  ];
  if (signerField) commands.push(['HINCRBY', signersKey, signerField, '1']);
  if (botNameField) commands.push(['HINCRBY', botNamesKeyFor(day), botNameField, '1']);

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
    botNameField,
    dayKey,
    daysKey,
    totalKey,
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

/**
 * @param {{ event: string, path: string, ua?: string | null, now?: Date, identity?: { family?: string, verification?: string, signerHost?: string | null, unverified?: UnverifiedSignature | null } | Promise<{ family?: string, verification?: string, signerHost?: string | null, unverified?: UnverifiedSignature | null }>, env?: Record<string, string | undefined>, fetchImpl?: typeof fetch }} hit
 * @returns {Promise<{ ok: boolean, reason?: string, field?: string, day?: string, signerField?: string | null, unverifiedField?: string }>}
 */
export async function recordHit({ event, path, ua, now, identity, env = process.env, fetchImpl = fetch }) {
  let keys;
  try {
    const { family, verification, signerHost = null, unverified = null } = await settleIdentity(identity);
    const countedFamily = family && isKnownFamily(family) ? family : classifyClient(ua);
    const notABot = event === 'page' && verification !== 'signed' && !isPageClient(countedFamily);

    if (notABot && !unverified) {
      return { ok: false, reason: 'not-a-bot' };
    }

    const store = readStoreConfig(env);
    if (!store) return { ok: false, reason: 'no-store' };

    const at = now ?? new Date();
    const failed = unverified ? await unverifiedCommand(store, unverified, at, fetchImpl) : null;

    if (notABot && failed) {
      const response = await pipeline(store, [failed.command, ['SADD', DAYS_KEY, counterDay(at)]], fetchImpl);
      return { ok: false, reason: response.ok ? 'not-a-bot' : `status-${response.status}`, unverifiedField: failed.field };
    }

    const seenSignerHosts = isSignerHost(signerHost) ? await readSignerHosts(store, counterDay(at), fetchImpl) : null;
    const unnamedBot = countedFamily === UNNAMED_BOT_FAMILY && verification === SELF_REPORTED;
    const botName = unnamedBot ? botNameFrom(ua) : null;
    const seenBotNames = botName ? await readBotNames(store, counterDay(at), fetchImpl) : null;
    keys = hitKeys({
      event,
      path,
      ua,
      family: countedFamily,
      verification,
      signerHost: seenSignerHosts ? signerHost : null,
      seenSignerHosts: seenSignerHosts ?? [],
      botName: seenBotNames ? botName : null,
      seenBotNames: seenBotNames ?? [],
      now: at,
    });

    const commands = failed ? [...keys.commands, failed.command] : keys.commands;
    const response = await pipeline(store, commands, fetchImpl);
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
export function recentSignerDays(at) {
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
      recentSignerDays(at).map((day) => ['HKEYS', signersKeyFor(day)]),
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
 * @param {string} day
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<Set<string> | null>}
 */
async function readBotNames(store, day, fetchImpl) {
  const fields = await readFieldNames(store, botNamesKeyFor(day), fetchImpl);
  return fields && botNamesFrom(fields);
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
    const seen = facts.clientName === null ? null : await readMcpNamed(store, counterDay(at), fetchImpl);
    const keys = mcpCensusKeys(
      seen ? facts : { ...facts, clientName: null, protocolVersion: null },
      seen ?? { names: [], versions: [] },
      at,
      { selfAudit }
    );

    const response = await pipeline(store, keys.commands, fetchImpl);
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
    const keys = a2aCensusKeys(facts, now ?? new Date(), { selfAudit });
    const response = await pipeline(store, keys.commands, fetchImpl);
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
