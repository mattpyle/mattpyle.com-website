import { classifyClient, isClientName } from './agent-hits.mjs';

export const BOT_CHECK_KEY = 'bots:vercel:v1';

export const BOT_CHECK_TURN_KEY = 'bots:vercel:v1:turn';

export const BOT_CHECK_INTERVAL_SECONDS = 60 * 60;

export const CHECK_WINDOW_HOURS = Object.freeze({ day: 24, week: 168, month: 720 });

const METRICS_URL = 'https://api.vercel.com/v1/observability/metrics';

const LOOKUP_TIMEOUT_MS = 90_000;

const MAX_ROWS = 50_000;

/**
 * @typedef {keyof typeof CHECK_WINDOW_HOURS} CheckWindow
 * @typedef {{ verified: number, requests: number }} CheckedClient
 * @typedef {{ checkedAt: string, windows: Record<CheckWindow, Record<string, CheckedClient>> }} BotCheck
 * @typedef {{ token: string, teamId: string, projectId: string }} BotCheckConfig
 */

const WINDOWS = /** @type {CheckWindow[]} */ (Object.keys(CHECK_WINDOW_HOURS));

/**
 * @param {Record<string, string | undefined>} env
 * @returns {BotCheckConfig | null}
 */
export function readBotCheckConfig(env) {
  const token = env.BOT_CHECK_VERCEL_TOKEN?.trim();
  const teamId = env.BOT_CHECK_VERCEL_TEAM_ID?.trim();
  const projectId = env.VERCEL_PROJECT_ID?.trim();
  return token && teamId && projectId ? { token, teamId, projectId } : null;
}

/**
 * @param {Array<{ dimensions: { clientUserAgent?: string | null, botVerified?: string | null }, values: { requests: number } }>} rows
 * @returns {Record<string, CheckedClient>}
 */
export function verifiedClients(rows) {
  /** @type {Map<string, CheckedClient>} */
  const clients = new Map();
  for (const { dimensions, values } of rows) {
    const name = classifyClient(dimensions.clientUserAgent);
    if (!isClientName(name)) continue;
    const client = clients.get(name) ?? { verified: 0, requests: 0 };
    client.requests += values.requests;
    if (dimensions.botVerified === 'pass') client.verified += values.requests;
    clients.set(name, client);
  }
  return Object.fromEntries([...clients].filter(([, { verified }]) => verified > 0));
}

/**
 * @param {BotCheckConfig} config
 * @param {number} hours
 * @param {Date} now
 * @param {typeof fetch} fetchImpl
 */
async function lookUpWindow({ token, teamId, projectId }, hours, now, fetchImpl) {
  const response = await fetchImpl(`${METRICS_URL}?teamId=${encodeURIComponent(teamId)}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      metrics: { requests: { metric: 'vercel.request.count', aggregation: 'count' } },
      groupBy: ['clientUserAgent', 'botVerified'],
      filter: 'environment:"production"',
      rowLimit: MAX_ROWS,
      scope: { ownerId: teamId, projectIds: [projectId] },
      timeRange: { start: new Date(now.getTime() - hours * 3_600_000).toISOString(), end: now.toISOString() },
    }),
    signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Vercel answered ${response.status} for the last ${hours} hours`);
  const { summary, pagination } = await response.json();
  if (!Array.isArray(summary) || summary.length === 0) throw new Error(`Vercel returned no requests for the last ${hours} hours`);
  if (pagination?.hasMore) throw new Error(`Vercel returned more than ${MAX_ROWS} rows for the last ${hours} hours`);
  return verifiedClients(summary);
}

/**
 * @param {BotCheckConfig} config
 * @param {Date} now
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<BotCheck>}
 */
export async function lookUpBots(config, now, fetchImpl = fetch) {
  const [day, week, month] = await Promise.all(
    WINDOWS.map((window) => lookUpWindow(config, CHECK_WINDOW_HOURS[window], now, fetchImpl))
  );
  return { checkedAt: now.toISOString(), windows: { day, week, month } };
}

/**
 * @param {unknown} stored
 * @returns {BotCheck | null}
 */
export function parseBotCheck(stored) {
  return typeof stored === 'string' ? JSON.parse(stored) : null;
}

/**
 * @param {BotCheck | null | undefined} check
 * @param {string} client
 * @param {CheckWindow} window
 * @returns {number | null}
 */
export function vercelVerifiedPercent(check, client, window) {
  if (!check || !isClientName(client)) return null;
  const found = check.windows[window][client];
  return found ? Math.round((found.verified / found.requests) * 100) : 0;
}
