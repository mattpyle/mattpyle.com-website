import { createHttpObserver } from './http-observations.mjs';
import { deliverObservation } from './observation-delivery.mjs';

const week = 7 * 86400000;

/** @param {Record<string, string | undefined>} env */
export function configuredHttpObserver(env) {
  if (env.EBSY_HTTP_ENABLED !== 'true' || env.VERCEL !== '1' || env.VERCEL_ENV !== 'production') return;
  const { EBSY_HTTP_TOKEN: token, EBSY_HTTP_START: start } = env;
  if (!token || !/^[A-Za-z0-9._~-]{32,}$/.test(token) || !start || !/^\d{13}$/.test(start)) return;
  if ([env.EBSY_MCP_KEY, env.EBSY_MCP_TOKEN, env.EBSY_A2A_KEY, env.EBSY_A2A_TOKEN].includes(token)) return;
  const open = Number(start);
  const active = () => Date.now() >= open && Date.now() < open + week;
  const observe = createHttpObserver(row => {
    if (active()) return deliverObservation('https://ebsy-receiver.vercel.app/http', token, row);
  }, true);
  /** @type {typeof observe} */
  const pilot = (...args) => active() ? observe(...args) : undefined;
  return pilot;
}
