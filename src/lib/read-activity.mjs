import { waitUntil } from '@vercel/functions';
import { readStoreConfig } from './agent-hits.mjs';
import { pipeline, readAgentTraffic } from './agent-traffic.mjs';
import { BOT_CHECK_INTERVAL_SECONDS, BOT_CHECK_KEY, BOT_CHECK_TURN_KEY, lookUpBots, readBotCheckConfig } from './vercel-bot-check.mjs';

/**
 * @param {{ env?: Record<string, string | undefined>, fetchImpl?: typeof fetch, now: Date }} options
 * @returns {Promise<boolean>}
 */
export async function refreshBotCheck({ env = process.env, fetchImpl = fetch, now }) {
  const config = readBotCheckConfig(env);
  const store = readStoreConfig(env);
  if (!config || !store) return false;
  const [turn] = await pipeline(
    store,
    [['SET', BOT_CHECK_TURN_KEY, now.toISOString(), 'NX', 'EX', String(BOT_CHECK_INTERVAL_SECONDS)]],
    fetchImpl
  );
  if (turn === null) return false;
  const check = await lookUpBots(config, now, fetchImpl);
  await pipeline(store, [['SET', BOT_CHECK_KEY, JSON.stringify(check)]], fetchImpl);
  return true;
}

/** @param {{ now: Date, fixture?: string | null }} options */
export async function readActivity(options) {
  const traffic = await readAgentTraffic(options);
  waitUntil(
    refreshBotCheck({ now: options.now }).catch((error) => {
      console.error('The hourly Vercel bot check failed:', error);
    })
  );
  return traffic;
}
