import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ABSENT_FAMILY,
  COUNTER_TIME_ZONE,
  EVENTS,
  FALLBACK_FAMILY,
  KEY_VERSION,
  KEY_VERSIONS,
  LEGACY_KEY_VERSION,
  MAX_SIGNER_HOSTS_PER_DAY,
  OTHER_SIGNER_HOST,
  VERIFICATION_STATES,
  dayKeyFor,
  MONTHS_KEY,
  ROLLUP_LOCK_KEY,
  UNNAMED_PAGE,
  UNNAMED_WELL_KNOWN,
  classifyClient,
  counterDay,
  counterHour,
  counterPath,
  hitKeys,
  isCounterMonth,
  clientNamesKeyFor,
  isClientName,
  isPageClient,
  isSignerHost,
  monthFieldFor,
  monthKeyFor,
  monthOf,
  parseHitField,
  parseMonthField,
  parseSignerField,
  readStoreConfig,
  recordHit,
  signerHostField,
  signerHostsFrom,
  signersKeyFor,
} from '../src/lib/agent-hits.mjs';
import { AGENT_SURFACE_PATHS, WELL_KNOWN_SURFACE_PATHS } from '../src/lib/agent-surfaces.mjs';
import { PAGE_PATHS } from '../src/data/page-paths.mjs';
import { GET as robotsTxt } from '../src/pages/robots.txt.ts';
import { withoutBudget } from './helpers/without-budget.mjs';

function spyFetch(response = { ok: true, status: 200 }) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    if (response instanceof Error) throw response;
    const commands = JSON.parse(init.body);
    if (commands[0][0] === 'SMEMBERS') return new Response(JSON.stringify(commands.map(() => ({ result: [] }))), { status: 200 });
    return response;
  };
  impl.calls = calls;
  return impl;
}

const STORE_ENV = {
  UPSTASH_REDIS_REST_URL: 'https://example.upstash.io',
  UPSTASH_REDIS_REST_TOKEN: 'token',
};

test('buckets are UTC, not local, and this is the deliberate exception', () => {
  assert.equal(COUNTER_TIME_ZONE, 'UTC');
  assert.equal(counterDay(new Date('2026-08-05T05:00:00Z')), '2026-08-05');
  assert.equal(counterDay(new Date('2026-08-05T23:59:59Z')), '2026-08-05');
  assert.equal(counterDay(new Date('2026-08-06T00:00:00Z')), '2026-08-06');
});

test('the day is lexically sortable and the hour is zero padded', () => {
  assert.match(counterDay(new Date('2026-01-05T07:30:00Z')), /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(counterHour(new Date('2026-08-04T00:00:00Z')), '00');
  assert.equal(counterHour(new Date('2026-08-04T09:59:59Z')), '09');
  assert.equal(counterHour(new Date('2026-08-04T23:00:00Z')), '23');
});

test('a Vancouver day is reconstructible from the UTC hours, which is the point', () => {
  const evening = new Date('2026-08-05T05:00:00Z');
  assert.equal(counterDay(evening), '2026-08-05');
  assert.equal(counterHour(evening), '05');

  const localDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Vancouver' }).format(evening);
  assert.equal(localDay, '2026-08-04');

  const start = new Date('2026-08-04T07:00:00Z');
  const end = new Date('2026-08-05T06:00:00Z');
  assert.equal(`${counterDay(start)}T${counterHour(start)}` <= `${counterDay(evening)}T${counterHour(evening)}`, true);
  assert.equal(`${counterDay(evening)}T${counterHour(evening)}` <= `${counterDay(end)}T${counterHour(end)}`, true);
});

test('the named crawlers classify to their own family', () => {
  const cases = [
    ['Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.2; +https://openai.com/gptbot', 'gptbot'],
    ['Mozilla/5.0 (compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot)', 'oai-searchbot'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36; compatible; ChatGPT-User/1.0; +https://openai.com/bot', 'chatgpt-user'],
    ['Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)', 'claudebot'],
    ['Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +Claude-User@anthropic.com)', 'claude-user'],
    ['Mozilla/5.0 (compatible; Claude-SearchBot/1.0; +https://www.anthropic.com)', 'claude-searchbot'],
    ['anthropic-ai', 'anthropic-ai'],
    ['Mozilla/5.0 (compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)', 'perplexitybot'],
    ['Mozilla/5.0 (compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)', 'perplexity-user'],
    ['Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)', 'googlebot'],
    ['Mozilla/5.0 (compatible; Google-Extended/1.0)', 'google-extended'],
    ['Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)', 'bingbot'],
    ['CCBot/2.0 (https://commoncrawl.org/faq/)', 'ccbot'],
    ['Mozilla/5.0 (compatible; Bytespider; spider-feedback@bytedance.com)', 'bytespider'],
    ['meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)', 'meta-externalagent'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16 Safari/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)', 'applebot'],
    ['Mozilla/5.0 (compatible; Amazonbot/0.1; +https://developer.amazon.com/support/amazonbot)', 'amazonbot'],
  ];
  for (const [ua, family] of cases) {
    assert.equal(classifyClient(ua), family, ua);
  }
});

test('the live-retrieval clients are families of their own, not one search bucket', () => {
  const retrieval = {
    'Mozilla/5.0 (compatible; ChatGPT-User/1.0; +https://openai.com/bot)': 'chatgpt-user',
    'Mozilla/5.0 (compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot)': 'oai-searchbot',
    'Mozilla/5.0 (compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)': 'perplexitybot',
    'Mozilla/5.0 (compatible; Perplexity-User/1.0)': 'perplexity-user',
    'Mozilla/5.0 (compatible; Claude-User/1.0)': 'claude-user',
  };
  const training = {
    'Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)': 'gptbot',
    'Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)': 'claudebot',
  };

  for (const [ua, family] of Object.entries({ ...retrieval, ...training })) {
    assert.equal(classifyClient(ua), family, ua);
  }

  const families = [...Object.values(retrieval), ...Object.values(training)];
  assert.equal(new Set(families).size, families.length, 'no two of these may share a family');
});

test('a longer crawler name is not swallowed by the shorter one it contains', () => {
  assert.equal(classifyClient('Mozilla/5.0 (compatible; Applebot-Extended/0.1)'), 'applebot-extended');
});

test('the script tells classify separately from browsers', () => {
  assert.equal(classifyClient('curl/8.7.1'), 'curl');
  assert.equal(classifyClient('Wget/1.21.4'), 'wget');
  assert.equal(classifyClient('python-requests/2.32.3'), 'python-requests');
  assert.equal(classifyClient('node'), 'node');
  assert.equal(classifyClient('node/24.3.0'), 'node');
  assert.equal(classifyClient('undici/6'), 'undici');
  assert.equal(classifyClient('Go-http-client/2.0'), 'go-http-client');
});

test('a real browser classifies as browser', () => {
  const chrome =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  const safari =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
  assert.equal(classifyClient(chrome), 'browser');
  assert.equal(classifyClient(safari), 'browser');
});

test('a person in a less common browser is not mistaken for a bot', () => {
  const engine = 'AppleWebKit/537.36 (KHTML, like Gecko)';
  for (const ua of [
    `Mozilla/5.0 (Linux; Android 14; SM-S918B) ${engine} SamsungBrowser/27.0 Chrome/125.0.0.0 Mobile Safari/537.36`,
    `Mozilla/5.0 (X11; Linux x86_64) ${engine} Chrome/130.0.0.0 Safari/537.36 Vivaldi/7.0`,
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) GSA/340.0 Mobile/15E148 Safari/604.1',
    'Mozilla/5.0 (compatible; MSIE 10.0; Windows NT 6.2; Trident/6.0)',
  ]) {
    assert.equal(classifyClient(ua), 'browser', ua);
    assert.equal(isPageClient(classifyClient(ua)), false, ua);
  }
});

test('a crawler nobody has listed is counted under its own name, and one that gives no name is still a bot', () => {
  assert.equal(classifyClient('Mozilla/5.0 (compatible; SomeNewBot/1.0; +https://example.com/bot)'), 'somenewbot');
  assert.equal(classifyClient('Mozilla/5.0 (compatible; YandexRenderResourcesBot/1.0)'), 'yandexrenderresourcesbot');
  assert.equal(classifyClient('Mozilla/5.0 (+https://example.com/bot)'), 'other-bot');
  assert.equal(isPageClient('other-bot'), true);
});

test("the site's own auditor is a named family, not a nameless bot", () => {
  const steward = 'steward-audit/0.2.0 (+https://www.mattpyle.com/steward)';
  assert.equal(classifyClient(steward), 'steward-audit');
  assert.equal(isPageClient('steward-audit'), true);
});

test('garbage lands in other and mints no new family', () => {
  const garbage = '<script>alert(1)</script>   ' + 'x'.repeat(4000);
  assert.equal(classifyClient(garbage), FALLBACK_FAMILY);
  assert.equal(classifyClient('hello there'), FALLBACK_FAMILY);
});

test('an absent user agent is its own family, not unknown', () => {
  assert.equal(classifyClient(null), ABSENT_FAMILY);
  assert.equal(classifyClient(undefined), ABSENT_FAMILY);
  assert.equal(classifyClient('   '), ABSENT_FAMILY);
});

test('a client cannot name itself after a verified host, this site, or one of the unnamed groups', () => {
  for (const name of ['signer.example', 'steward-audit', 'argus', 'browser', 'other', 'none', 'other-bot', 'Has|Pipe', '', null]) {
    assert.equal(isClientName(name), false, String(name));
  }
  assert.equal(classifyClient('argus/1.0'), FALLBACK_FAMILY);
  assert.equal(classifyClient('browser/1.0'), FALLBACK_FAMILY);
});

test("Google-Agent's Chrome user agent is Google-Agent, not a browser", () => {
  const ua =
    'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)';
  assert.equal(classifyClient(ua), 'google-agent');
});

test('every crawler robots.txt names has a family, or is accounted for', async () => {
  const robots = await (await robotsTxt(/** @type {any} */ ({ site: new URL('https://www.mattpyle.com') }))).text();
  const named = [...robots.matchAll(/^User-agent: (?!\*)(.+)$/gm)].map((match) => match[1].trim());
  assert.ok(named.length > 10, 'robots.txt should still name the AI crawlers');
  for (const agent of named) {
    const family = classifyClient(`Mozilla/5.0 (compatible; ${agent}/1.0)`);
    assert.notEqual(family, FALLBACK_FAMILY, `${agent} falls through to ${FALLBACK_FAMILY}`);
    assert.notEqual(family, 'other-bot', `${agent} is welcomed by name but counted as other-bot`);
  }
});

test('every client that gives a name counts for the page class, and a person or a nameless client does not', () => {
  for (const name of ['claudebot', 'curl', 'signer.example', 'steward-audit']) assert.equal(isPageClient(name), true, name);
  for (const name of ['browser', FALLBACK_FAMILY, ABSENT_FAMILY]) assert.equal(isPageClient(name), false, name);
});

test('every key carries the version prefix', () => {
  const keys = hitKeys({ event: 'surface', path: '/llms.txt', ua: 'curl/8', now: new Date('2026-08-04T20:00:00Z') });
  for (const key of [keys.dayKey, keys.daysKey]) {
    assert.ok(key.startsWith(`hits:${KEY_VERSION}:`), key);
  }
});

test('the key schema is three commands in one pipeline, and a fourth that remembers a name', () => {
  const keys = hitKeys({ event: 'surface', path: '/agents.md', ua: 'curl/8', now: new Date('2026-08-04T20:00:00Z') });
  assert.deepEqual(keys.commands, [
    ['HINCRBY', 'hits:v2:day:2026-08-04', '20|surface|curl|/agents.md|', '1'],
    ['SADD', 'hits:v2:days', '2026-08-04'],
    ['SADD', 'hits:v2:names:2026-08-04', 'curl'],
  ]);
});

test('v2 is written and v1 is only ever read', () => {
  assert.equal(KEY_VERSION, 'v2');
  assert.deepEqual(KEY_VERSIONS, [LEGACY_KEY_VERSION, KEY_VERSION]);
  const keys = hitKeys({ event: 'surface', path: '/llms.txt', ua: 'curl/8', now: new Date('2026-08-04T20:00:00Z') });
  for (const [, key] of keys.commands) assert.ok(!key.startsWith('hits:v1:'), key);
  assert.equal(dayKeyFor('2026-08-04', LEGACY_KEY_VERSION), 'hits:v1:day:2026-08-04');
  assert.equal(monthKeyFor('2026-08', LEGACY_KEY_VERSION), 'hits:v1:month:2026-08');
});

test('the verification state is the fifth part, bounded to three values and empty', () => {
  assert.deepEqual(VERIFICATION_STATES, ['signed', 'self-reported']);
  const at = new Date('2026-08-04T20:00:00Z');
  for (const state of VERIFICATION_STATES) {
    const keys = hitKeys({ event: 'surface', path: '/llms.txt', ua: 'curl/8', verification: state, now: at });
    assert.equal(keys.field, `20|surface|curl|/llms.txt|${state}`);
    assert.equal(parseHitField(keys.field).verification, state);
  }
  const forged = hitKeys({ event: 'surface', path: '/llms.txt', ua: 'curl/8', verification: 'trust-me', now: at });
  assert.equal(forged.field, '20|surface|curl|/llms.txt|');
  assert.equal(parseHitField('20|surface|curl|/llms.txt|trust-me'), null);
  const family = hitKeys({ event: 'surface', path: '/llms.txt', ua: 'curl/8', family: 'evil|x', now: at });
  assert.equal(family.family, 'curl');
});

test('a v1 field reads as the empty state and a v2 field does not read as v1', () => {
  assert.deepEqual(parseHitField('20|surface|curl|/llms.txt', LEGACY_KEY_VERSION), {
    hour: '20',
    event: 'surface',
    family: 'curl',
    path: '/llms.txt',
    verification: '',
  });
  assert.equal(parseHitField('20|surface|curl|/llms.txt|signed', LEGACY_KEY_VERSION), null);
  assert.equal(parseHitField('20|surface|curl|/llms.txt'), null);
  assert.deepEqual(parseMonthField('surface|curl|/llms.txt', LEGACY_KEY_VERSION).verification, '');
  assert.equal(monthFieldFor({ event: 'surface', family: 'curl', path: '/llms.txt' }, LEGACY_KEY_VERSION), 'surface|curl|/llms.txt');
});

test('the rollup keys carry the version prefix and no hit ever writes one', () => {
  const keys = hitKeys({ event: 'surface', path: '/llms.txt', ua: 'curl/8', now: new Date('2026-08-04T20:00:00Z') });
  for (const key of [MONTHS_KEY, monthKeyFor('2026-08')]) {
    assert.ok(key.startsWith(`hits:${KEY_VERSION}:`), key);
  }
  assert.equal(ROLLUP_LOCK_KEY, 'hits:v1:rollup');
  const written = keys.commands.map(([, key]) => key);
  for (const key of [MONTHS_KEY, monthKeyFor('2026-08'), ROLLUP_LOCK_KEY]) {
    assert.ok(!written.includes(key), key);
  }
});

test('a month field is a day field with the hour dropped, and the two cannot be confused', () => {
  const keys = hitKeys({ event: 'surface', path: '/llms.txt', ua: 'curl/8', now: new Date('2026-08-04T20:00:00Z') });
  const parsed = parseHitField(keys.field);
  const monthField = monthFieldFor(parsed);

  assert.equal(monthField, 'surface|curl|/llms.txt|');
  assert.equal(monthField.split('|').length, 4);
  assert.deepEqual(parseMonthField(monthField), { event: 'surface', family: 'curl', path: '/llms.txt', verification: '' });

  assert.equal(parseMonthField(keys.field), null);
  assert.equal(parseHitField(monthField), null);
});

test('a month is the first seven characters of a day, and only a real month passes', () => {
  assert.equal(monthOf('2026-08-04'), '2026-08');
  for (const month of ['2026-08', '2026-01', '2026-12']) assert.equal(isCounterMonth(month), true, month);
  for (const month of ['2026-13', '2026-00', '2026-8', '26-08', '2026-08-04', 'nonsense', '']) {
    assert.equal(isCounterMonth(month), false, month);
  }
});

test('the field is hour, event, family, path, state and cannot be ambiguous', () => {
  const keys = hitKeys({ event: 'markdown', path: '/about/', ua: null, now: new Date('2026-08-04T20:00:00Z') });
  assert.equal(keys.field, `20|markdown|${ABSENT_FAMILY}|/about|`);
  assert.equal(keys.field.split('|').length, 5);
  assert.equal(keys.hour, '20');
  assert.equal(keys.day, '2026-08-04');
});

test('the hour leads the field so one hour is a prefix match and a day sorts chronologically', () => {
  const at = (iso) => hitKeys({ event: 'surface', path: '/llms.txt', ua: 'curl/8', now: new Date(iso) }).field;
  const morning = at('2026-08-04T09:15:00Z');
  const evening = at('2026-08-04T21:15:00Z');
  assert.ok(morning.startsWith('09|'));
  assert.ok(evening.startsWith('21|'));
  assert.ok(morning < evening, 'zero padded hours must sort lexically');
});

test('every event class is countable and nothing else is', () => {
  for (const event of EVENTS) {
    assert.ok(hitKeys({ event, path: '/', ua: 'curl/8' }).field.includes(`|${event}|`));
  }
  assert.throws(() => hitKeys({ event: 'pageview', path: '/', ua: 'curl/8' }), /unknown event class/);
});

test('every advertised surface keeps its own path key', () => {
  for (const path of [...AGENT_SURFACE_PATHS, ...WELL_KNOWN_SURFACE_PATHS]) {
    assert.equal(counterPath('surface', path), path);
    assert.equal(counterPath('surface', `${path}/`), path);
  }
});

test('an unpublished well-known path buckets rather than minting a key', () => {
  assert.equal(counterPath('surface', '/.well-known/ai-plugin.json'), UNNAMED_WELL_KNOWN);
  assert.equal(counterPath('surface', '/.well-known/whatever-they-invent-next'), UNNAMED_WELL_KNOWN);
  assert.equal(counterPath('surface', `/.well-known/${'x'.repeat(500)}`), UNNAMED_WELL_KNOWN);
});

test('page paths keep their own key and hostile shapes do not', () => {
  assert.equal(counterPath('markdown', '/writing/accessibility-and-ai/'), '/writing/accessibility-and-ai');
  assert.equal(counterPath('markdown', '/'), '/');
  assert.equal(counterPath('markdown', `/writing/${'x'.repeat(200)}`), UNNAMED_PAGE);
  assert.equal(counterPath('markdown', '/a/b/c/d/e/f'), UNNAMED_PAGE);
  assert.equal(counterPath('markdown', '/writing/Foo?bar=1'), UNNAMED_PAGE);
  assert.equal(counterPath('markdown', '/writing/%00'), UNNAMED_PAGE);
});

test('a page hit keys exactly like the other two classes', () => {
  const keys = hitKeys({
    event: 'page',
    path: '/writing/accessibility-and-ai/',
    ua: 'Mozilla/5.0 (compatible; PerplexityBot/1.0)',
    now: new Date('2026-08-04T20:00:00Z'),
  });
  assert.deepEqual(keys.commands, [
    ['HINCRBY', 'hits:v2:day:2026-08-04', '20|page|perplexitybot|/writing/accessibility-and-ai|', '1'],
    ['SADD', 'hits:v2:days', '2026-08-04'],
    ['SADD', 'hits:v2:names:2026-08-04', 'perplexitybot'],
  ]);
  assert.equal(keys.field.split('|').length, 5);
});

test('a published page keeps its own key and anything else buckets', () => {
  for (const path of PAGE_PATHS) {
    assert.equal(counterPath('page', path), path);
    assert.equal(counterPath('page', path === '/' ? '/' : `${path}/`), path);
  }

  assert.equal(counterPath('page', '/writing/no-such-post'), UNNAMED_PAGE);
  assert.equal(counterPath('page', '/writing/a'), UNNAMED_PAGE);
  assert.equal(counterPath('page', `/writing/${'x'.repeat(200)}`), UNNAMED_PAGE);
  assert.equal(counterPath('page', '/writing/Foo?bar=1'), UNNAMED_PAGE);

  assert.equal(counterPath('markdown', '/writing/no-such-post'), '/writing/no-such-post');
});

test('the generated page list is canonical, so a lookup can never miss on a slash', () => {
  for (const path of PAGE_PATHS) {
    assert.ok(path.startsWith('/'), path);
    assert.equal(path === '/' || !path.endsWith('/'), true, path);
    assert.equal(path, path.toLowerCase(), path);
  }
  assert.ok(PAGE_PATHS.includes('/'), 'the homepage is a page');
  assert.equal(new Set(PAGE_PATHS).size, PAGE_PATHS.length);
});

test('a garbage request cannot widen the key space in any component', () => {
  const keys = hitKeys({
    event: 'markdown',
    path: '/x/y/z/q/r/s/t',
    ua: 'definitely-not-a-real-client ' + 'z'.repeat(9000),
    now: new Date('2026-08-04T20:00:00Z'),
  });
  assert.equal(keys.field, `20|markdown|${FALLBACK_FAMILY}|${UNNAMED_PAGE}|`);
  assert.ok(keys.field.length < 64);
});

test('no env vars means no store, no throw, and no fetch attempted', async () => {
  const fetchImpl = spyFetch();
  const result = await recordHit({ event: 'surface', path: '/llms.txt', ua: 'curl/8', env: {}, fetchImpl });
  assert.deepEqual(result, { ok: false, reason: 'no-store' });
  assert.equal(fetchImpl.calls.length, 0);
});

test('half a config is no config', async () => {
  const fetchImpl = spyFetch();
  const env = { UPSTASH_REDIS_REST_URL: 'https://example.upstash.io' };
  assert.equal(readStoreConfig(env), null);
  await recordHit({ event: 'surface', path: '/llms.txt', ua: 'curl/8', env, fetchImpl });
  assert.equal(fetchImpl.calls.length, 0);
});

test('either env var pair configures the store, and a trailing slash is trimmed', () => {
  assert.deepEqual(readStoreConfig({ ...STORE_ENV }), { url: 'https://example.upstash.io', token: 'token' });
  assert.deepEqual(readStoreConfig({ KV_REST_API_URL: 'https://a/', KV_REST_API_TOKEN: 'b' }), {
    url: 'https://a',
    token: 'b',
  });
});

test('a hit reads the week of names, then is one POST to the pipeline endpoint carrying every command', async () => {
  const fetchImpl = spyFetch();
  const result = await recordHit({
    event: 'surface',
    path: '/llms.txt',
    ua: 'curl/8.7.1',
    now: new Date('2026-08-04T20:00:00Z'),
    env: STORE_ENV,
    fetchImpl,
  });
  assert.equal(result.ok, true);
  assert.equal(fetchImpl.calls.length, 2);

  const [names, call] = fetchImpl.calls;
  const read = JSON.parse(names.init.body);
  assert.deepEqual(read, [
    ['SMEMBERS', clientNamesKeyFor('2026-08-04')],
    ['SUNION', ...['2026-08-03', '2026-08-02', '2026-08-01', '2026-07-31', '2026-07-30', '2026-07-29'].map((day) => clientNamesKeyFor(day))],
  ]);
  assert.equal(call.url, 'https://example.upstash.io/pipeline');
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.headers.Authorization, 'Bearer token');
  assert.deepEqual(withoutBudget(JSON.parse(call.init.body)), [
    ['HINCRBY', 'hits:v2:day:2026-08-04', '20|surface|curl|/llms.txt|', '1'],
    ['SADD', 'hits:v2:days', '2026-08-04'],
    ['SADD', 'hits:v2:names:2026-08-04', 'curl'],
  ]);
});

test('an identity is awaited, and its state lands in the field', async () => {
  const fetchImpl = spyFetch();
  await recordHit({
    event: 'surface',
    path: '/llms.txt',
    ua: 'curl/8.7.1',
    identity: Promise.resolve({ family: 'curl', verification: 'signed' }),
    now: new Date('2026-08-04T20:00:00Z'),
    env: STORE_ENV,
    fetchImpl,
  });
  assert.equal(JSON.parse(fetchImpl.calls.at(-1).init.body)[0][2], '20|surface|curl|/llms.txt|signed');
});

test('a rejected identity is a hit counted on its user agent alone', async () => {
  const fetchImpl = spyFetch();
  const result = await recordHit({
    event: 'surface',
    path: '/llms.txt',
    ua: 'curl/8.7.1',
    identity: Promise.reject(new Error('directory down')),
    now: new Date('2026-08-04T20:00:00Z'),
    env: STORE_ENV,
    fetchImpl,
  });
  assert.equal(result.ok, true);
  assert.equal(result.field, '20|surface|curl|/llms.txt|');
});

test('a signed request passes the page gate a browser user agent would not', async () => {
  const chrome =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  const fetchImpl = spyFetch();
  const result = await recordHit({
    event: 'page',
    path: '/about/',
    ua: chrome,
    identity: { family: 'other-bot', verification: 'signed' },
    now: new Date('2026-08-04T20:00:00Z'),
    env: STORE_ENV,
    fetchImpl,
  });
  assert.equal(result.field, '20|page|other-bot|/about|signed');
});

test('the request body carries no user agent, no header and no per-request detail', async () => {
  const ua = 'Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)';
  const fetchImpl = spyFetch();
  await recordHit({ event: 'surface', path: '/agents.md', ua, env: STORE_ENV, fetchImpl });
  const body = fetchImpl.calls.map(({ init }) => init.body).join();
  assert.equal(body.includes(ua), false);
  assert.equal(body.includes('anthropic.com'), false);
  assert.equal(body.includes('Mozilla'), false);
  assert.ok(body.includes('claudebot'));
});

test('a store error is undercounting, never a throw', async () => {
  const failing = spyFetch(new Error('ECONNRESET'));
  const result = await recordHit({ event: 'surface', path: '/llms.txt', ua: 'curl/8', env: STORE_ENV, fetchImpl: failing });
  assert.equal(result.ok, false);

  const rejected = await recordHit({
    event: 'surface',
    path: '/llms.txt',
    ua: 'curl/8',
    env: STORE_ENV,
    fetchImpl: async () => ({ ok: false, status: 500 }),
  });
  assert.deepEqual(rejected.reason, 'status-500');
});

test('a named bot reading a page is counted', async () => {
  const fetchImpl = spyFetch();
  const result = await recordHit({
    event: 'page',
    path: '/writing/accessibility-and-ai/',
    ua: 'Mozilla/5.0 (compatible; ChatGPT-User/1.0; +https://openai.com/bot)',
    now: new Date('2026-08-04T20:00:00Z'),
    env: STORE_ENV,
    fetchImpl,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(fetchImpl.calls.at(-1).init.body)[0], [
    'HINCRBY',
    'hits:v2:day:2026-08-04',
    '20|page|chatgpt-user|/writing/accessibility-and-ai|',
    '1',
  ]);
});

test('a browser reading a page is not counted, and no fetch is attempted', async () => {
  const chrome =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  const fetchImpl = spyFetch();
  const result = await recordHit({ event: 'page', path: '/about/', ua: chrome, env: STORE_ENV, fetchImpl });
  assert.deepEqual(result, { ok: false, reason: 'not-a-bot' });
  assert.equal(fetchImpl.calls.length, 0);
});

test('an unrecognised or absent client reading a page is not counted either', async () => {
  for (const ua of ['hello there', null, undefined, '   ']) {
    const fetchImpl = spyFetch();
    const result = await recordHit({ event: 'page', path: '/about/', ua, env: STORE_ENV, fetchImpl });
    assert.equal(result.reason, 'not-a-bot', String(ua));
    assert.equal(fetchImpl.calls.length, 0, String(ua));
  }
});

test('the bots-only rule is on the page class alone', async () => {
  const chrome =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  for (const event of ['surface', 'markdown']) {
    const fetchImpl = spyFetch();
    const result = await recordHit({ event, path: '/llms.txt', ua: chrome, env: STORE_ENV, fetchImpl });
    assert.equal(result.ok, true, event);
    assert.equal(fetchImpl.calls.length, 1, event);
  }
});

test('a bad event class fails inside recordHit rather than reaching the caller', async () => {
  const fetchImpl = spyFetch();
  const result = await recordHit({ event: 'nope', path: '/llms.txt', ua: 'curl/8', env: STORE_ENV, fetchImpl });
  assert.equal(result.ok, false);
  assert.equal(fetchImpl.calls.length, 0);
});

const AT = new Date('2026-10-22T20:00:00Z');

function storeNaming(hosts, { hkeys = 'answer' } = {}) {
  const calls = [];
  const impl = async (url, init) => {
    const commands = JSON.parse(init.body);
    calls.push(withoutBudget(commands));
    if (commands[0][0] === 'HKEYS') {
      if (hkeys === 'fail') throw new Error('ECONNRESET');
      if (hkeys === '500') return { ok: false, status: 500 };
      return new Response(JSON.stringify([{ result: hosts.map((host) => `07|${host}`) }]), { status: 200 });
    }
    return { ok: true, status: 200 };
  };
  impl.calls = calls;
  return impl;
}

test('the signers hash is a v2 key of its own, with the hour leading a two-part field', () => {
  assert.equal(signersKeyFor('2026-10-22'), 'hits:v2:signers:2026-10-22');
  assert.deepEqual(parseSignerField('20|signer.example'), { hour: '20', host: 'signer.example' });
  assert.deepEqual(parseSignerField(`20|${OTHER_SIGNER_HOST}`), { hour: '20', host: OTHER_SIGNER_HOST });
  for (const bad of ['20|signer.example|extra', 'xx|signer.example', '20|', '20|Signer.Example', '20|a|b', '20|-bad.example', '20|no-dot']) {
    assert.equal(parseSignerField(bad), null, bad);
  }
});

test('a signer host is a lowercased DNS name or the bucket, and nothing else', () => {
  for (const ok of ['signer.example', 'agent.bot.goog', 'a-b.c-d.example', OTHER_SIGNER_HOST]) assert.ok(isSignerHost(ok), ok);
  for (const bad of ['Signer.example', 'signer', 'signer.example|x', 'signer.example:443', '', null, 7, `${'a'.repeat(250)}.example`]) {
    assert.equal(isSignerHost(bad), false, String(bad));
  }
  assert.ok(!OTHER_SIGNER_HOST.includes('.'), 'no hostname can collide with the bucket');
});

test('a day names at most sixteen hosts and the seventeenth is the bucket', () => {
  const named = Array.from({ length: MAX_SIGNER_HOSTS_PER_DAY }, (_, i) => `signer-${i}.example`);
  assert.equal(signerHostField('new.example', named.slice(0, 3)), 'new.example');
  assert.equal(signerHostField('signer-4.example', named), 'signer-4.example');
  assert.equal(signerHostField('new.example', named), OTHER_SIGNER_HOST);
  assert.equal(signerHostField('new.example', [...named.slice(0, 15), OTHER_SIGNER_HOST]), 'new.example');
  assert.equal(signerHostField(null, named), null);
  assert.equal(signerHostField('Not A Host', []), null);
  assert.equal(signerHostField(OTHER_SIGNER_HOST, []), null);
  assert.deepEqual([...signerHostsFrom(['07|a.example', '08|a.example', `09|${OTHER_SIGNER_HOST}`, 'junk'])], ['a.example']);
});

test('a signed hit is counted under its host, by the page it read, and in the signers hash', () => {
  const signed = { event: 'surface', path: '/llms.txt', ua: 'curl/8', family: 'other-bot', verification: 'signed', now: AT };
  const without = hitKeys(signed);
  const withHost = hitKeys({ ...signed, signerHost: 'signer.example' });
  assert.equal(without.commands.length, 2);
  assert.equal(without.field, '20|surface|other-bot|/llms.txt|signed');
  assert.equal(without.signerField, null);
  assert.equal(withHost.commands.length, 3);
  assert.equal(withHost.field, '20|surface|signer.example|/llms.txt|signed');
  assert.deepEqual(withHost.commands[2], ['HINCRBY', 'hits:v2:signers:2026-10-22', '20|signer.example', '1']);
  assert.equal(withHost.signerField, '20|signer.example');
});

test('an outside signer costs one read and writes its host; one of this site\'s own costs nothing extra', async () => {
  const listed = storeNaming([]);
  const known = await recordHit({
    event: 'surface',
    path: '/llms.txt',
    ua: 'curl/8',
    identity: { family: 'argus', verification: 'signed', signerHost: null },
    now: AT,
    env: STORE_ENV,
    fetchImpl: listed,
  });
  assert.equal(known.ok, true);
  assert.equal(known.signerField, null);
  assert.equal(listed.calls.length, 1);
  assert.equal(listed.calls[0].length, 2);

  const unlisted = storeNaming(['earlier.example']);
  const stranger = await recordHit({
    event: 'surface',
    path: '/llms.txt',
    ua: 'curl/8',
    identity: Promise.resolve({ family: 'other-bot', verification: 'signed', signerHost: 'signer.example' }),
    now: AT,
    env: STORE_ENV,
    fetchImpl: unlisted,
  });
  assert.equal(stranger.ok, true);
  assert.equal(stranger.field, '20|surface|signer.example|/llms.txt|signed');
  assert.equal(stranger.signerField, '20|signer.example');
  assert.deepEqual(unlisted.calls[0], [['HKEYS', 'hits:v2:signers:2026-10-22']]);
  assert.deepEqual(unlisted.calls[1][2], ['HINCRBY', 'hits:v2:signers:2026-10-22', '20|signer.example', '1']);
  assert.equal(unlisted.calls.length, 2);
});

test('the seventeenth host of a day is counted as the bucket', async () => {
  const full = storeNaming(Array.from({ length: MAX_SIGNER_HOSTS_PER_DAY }, (_, i) => `signer-${i}.example`));
  const result = await recordHit({
    event: 'surface',
    path: '/llms.txt',
    ua: 'curl/8',
    identity: { family: 'other-bot', verification: 'signed', signerHost: 'seventeenth.example' },
    now: AT,
    env: STORE_ENV,
    fetchImpl: full,
  });
  assert.equal(result.signerField, `20|${OTHER_SIGNER_HOST}`);
  assert.equal(result.field, '20|surface|other-bot|/llms.txt|signed');
  assert.deepEqual(full.calls[1][2], ['HINCRBY', 'hits:v2:signers:2026-10-22', `20|${OTHER_SIGNER_HOST}`, '1']);
});

test('a signers read that fails loses the host and never the hit', async () => {
  for (const hkeys of ['fail', '500']) {
    const store = storeNaming([], { hkeys });
    const result = await recordHit({
      event: 'surface',
      path: '/llms.txt',
      ua: 'curl/8',
      identity: { family: 'other-bot', verification: 'signed', signerHost: 'signer.example' },
      now: AT,
      env: STORE_ENV,
      fetchImpl: store,
    });
    assert.equal(result.ok, true, hkeys);
    assert.equal(result.signerField, null, hkeys);
    assert.equal(store.calls.length, 2, hkeys);
    assert.equal(store.calls[1].length, 2, 'the hit is written without a signers command');
  }
});

test('a host the schema would not store is dropped before any read is attempted', async () => {
  const store = storeNaming([]);
  const result = await recordHit({
    event: 'surface',
    path: '/llms.txt',
    ua: 'curl/8',
    identity: { family: 'other-bot', verification: 'signed', signerHost: 'not a host|at all' },
    now: AT,
    env: STORE_ENV,
    fetchImpl: store,
  });
  assert.equal(result.ok, true);
  assert.equal(result.signerField, null);
  assert.equal(store.calls.length, 1, 'no HKEYS for a host that could never be written');
});
