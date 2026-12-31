import { createMcpObserver } from './mcp-observations.mjs';
import { deliverObservation } from './observation-delivery.mjs';

/** @param {Record<string, string | undefined>} env */
export function configuredMcpObserver(env) {
  if (env.EBSY_MCP_ENABLED !== 'true' || env.VERCEL !== '1' || env.VERCEL_ENV !== 'production') return undefined;
  const { EBSY_MCP_URL: url, EBSY_MCP_KEY: key, EBSY_MCP_TOKEN: token } = env;
  if (!key || !/^[a-f0-9]{64}$/.test(key) || !token || !/^[A-Za-z0-9._~-]{32,}$/.test(token) || key === token) return undefined;
  if (url !== 'https://ebsy-receiver.vercel.app/mcp') return undefined;

  if ([env.EBSY_A2A_KEY, env.EBSY_A2A_TOKEN].some(value => value === key || value === token)) return undefined;
  return createMcpObserver({
    key: Buffer.from(key, 'hex'),
    sink: row => deliverObservation(url, token, row),
  });
}
