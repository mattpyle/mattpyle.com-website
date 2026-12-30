import assert from 'node:assert/strict';
import test from 'node:test';

import { buildActivityView } from '../src/lib/activity-view.mjs';
import { flattenTraffic, readAgentTraffic } from '../src/lib/agent-traffic.mjs';
import { refreshBotCheck } from '../src/lib/read-activity.mjs';

const NOW = new Date('2026-12-30T10:20:00Z');

const ENV = {
  UPSTASH_REDIS_REST_URL: 'https://store.test',
  UPSTASH_REDIS_REST_TOKEN: 'store-token',
  BOT_CHECK_VERCEL_TOKEN: 'vercel-token',
  BOT_CHECK_VERCEL_TEAM_ID: 'team_test',
  VERCEL_PROJECT_ID: 'prj_test',
};

const GPTBOT = 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.4; +https://openai.com/gptbot)';

const VERCEL_ROWS = [
  { dimensions: { clientUserAgent: GPTBOT, botVerified: 'pass' }, values: { requests: 35 } },
  { dimensions: { clientUserAgent: 'GPTBot', botVerified: '' }, values: { requests: 14 } },
  { dimensions: { clientUserAgent: 'ClaudeBot', botVerified: '' }, values: { requests: 14 } },
  { dimensions: { clientUserAgent: 'curl/8.7.1', botVerified: 'pass' }, values: { requests: 1 } },
  { dimensions: { clientUserAgent: 'curl/8.7.1', botVerified: '' }, values: { requests: 465 } },
  { dimensions: { clientUserAgent: '', botVerified: 'pass' }, values: { requests: 3 } },
];

/** @param {{ answer?: () => Response }} [options] */
function edges({ answer = () => Response.json({ summary: VERCEL_ROWS, pagination: { hasMore: false } }) } = {}) {
  /** @type {Map<string, string>} */
  const strings = new Map();
  /** @type {Array<{ url: string, body: any, authorization: string }>} */
  const lookups = [];
  const day = Object.entries({ '09|surface|gptbot|/llms.txt|self-reported': '7', '09|surface|claudebot|/llms.txt|self-reported': '2', '09|surface|curl|/llms.txt|self-reported': '4' }).flat();
  /** @param {string[]} command */
  const run = ([name, key, value, ...flags]) => {
    if (name === 'SMEMBERS') return key.startsWith('hits:v2') && key.includes('days') ? ['2026-12-30'] : [];
    if (name === 'HGETALL') return key.includes('v2:day:') ? day : [];
    if (name === 'GET') return strings.get(key) ?? null;
    if (name !== 'SET') throw new Error(`unexpected ${name}`);
    if (flags.includes('NX') && strings.has(key)) return null;
    strings.set(key, value);
    return 'OK';
  };
  /** @type {typeof fetch} */
  const fetchImpl = async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body));
    if (url === 'https://store.test/pipeline') return Response.json(body.map((/** @type {string[]} */ command) => ({ result: run(command) })));
    lookups.push({ url, body, authorization: new Headers(init?.headers).get('authorization') ?? '' });
    return answer();
  };
  return { fetchImpl, lookups };
}

/** @param {typeof fetch} fetchImpl */
async function clientsShown(fetchImpl) {
  const traffic = await readAgentTraffic({ env: ENV, fetchImpl, now: NOW });
  assert.ok(traffic.ok);
  const view = buildActivityView(flattenTraffic(traffic), NOW, { botCheck: traffic.botCheck });
  return Object.fromEntries(view.windows['7d'].external.clients.map(({ name, ver, count }) => [name, [ver, count]]));
}

test('a client Vercel verified shows its share, and one it did not verify stays self-reported', async () => {
  const { fetchImpl } = edges();
  assert.equal(await refreshBotCheck({ env: ENV, fetchImpl, now: NOW }), true);
  assert.deepEqual(await clientsShown(fetchImpl), {
    gptbot: ['71% Vercel verified', 7],
    curl: ['self-reported', 4],
    claudebot: ['self-reported', 2],
  });
});

test('Vercel is asked once per window for this project alone, and not again within the hour', async () => {
  const { fetchImpl, lookups } = edges();
  await refreshBotCheck({ env: ENV, fetchImpl, now: NOW });
  assert.equal(await refreshBotCheck({ env: ENV, fetchImpl, now: new Date(NOW.getTime() + 60_000) }), false);
  assert.deepEqual(
    lookups.map(({ body }) => (Date.parse(body.timeRange.end) - Date.parse(body.timeRange.start)) / 3_600_000),
    [24, 168, 720]
  );
  for (const { url, body, authorization } of lookups) {
    assert.equal(url, 'https://api.vercel.com/v1/observability/metrics?teamId=team_test');
    assert.deepEqual(body.scope, { ownerId: 'team_test', projectIds: ['prj_test'] });
    assert.equal(authorization, 'Bearer vercel-token');
  }
});

for (const [what, answer] of /** @type {Array<[string, () => Response]>} */ ([
  ['a refused key', () => Response.json({ error: 'forbidden' }, { status: 403 })],
  ['no rows', () => Response.json({ summary: [], pagination: { hasMore: false } })],
  ['a cut-off answer', () => Response.json({ summary: VERCEL_ROWS, pagination: { hasMore: true } })],
])) {
  test(`${what} is reported as a failure and nothing is stored`, async () => {
    const { fetchImpl } = edges({ answer });
    await assert.rejects(refreshBotCheck({ env: ENV, fetchImpl, now: NOW }), /Vercel (answered 403|returned)/);
    const traffic = await readAgentTraffic({ env: ENV, fetchImpl, now: NOW });
    assert.equal(traffic.ok && traffic.botCheck, null);
  });
}

test('a hit stored as IP-verified, before that check was removed, still counts', () => {
  const fields = { '09|surface|googlebot|/robots.txt|ip-verified': '5', '09|surface|googlebot|/robots.txt|self-reported': '2' };
  const rows = flattenTraffic({ dayHashes: [{ day: '2026-12-30', version: 'v2', fields }] });
  const [googlebot] = buildActivityView(rows, NOW).windows['7d'].external.clients;
  assert.deepEqual([googlebot.name, googlebot.ver, googlebot.count], ['googlebot', 'self-reported', 7]);
});
