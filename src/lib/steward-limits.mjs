import { readDeepLimits, readLimits, readReadLimits, readSessionLimits } from './mcp-rate-limit.mjs';

/**
 * @param {Record<string, string | undefined>} env
 * @returns {Array<{ tier: string, scope: string, cap: string, window: string }>}
 */
export function stewardLimitRows(env) {
  const fastLimits = readLimits(env);
  const deepLimits = readDeepLimits(env);
  const sessionLimits = readSessionLimits(env);
  const readTierLimits = readReadLimits(env);

  const windowHours = fastLimits.windowSeconds / 3600;

  const readWindowLabel =
    readTierLimits.windowSeconds === 60 ? 'One minute' : `${readTierLimits.windowSeconds} seconds`;

  const windowLabel = windowHours === 1 ? 'One hour' : `${windowHours} hours`;

  return [
    { tier: 'Fast', scope: 'Per caller', cap: `${fastLimits.perCaller}`, window: windowLabel },
    { tier: 'Fast', scope: 'Everyone together', cap: `${fastLimits.globalPerDay}`, window: 'One UTC day' },
    { tier: 'Deep', scope: 'Per caller', cap: `${deepLimits.perCaller}`, window: 'One UTC day' },
    { tier: 'Deep', scope: 'Everyone together', cap: `${deepLimits.globalPerDay}`, window: 'One UTC day' },
    { tier: 'Consultant session', scope: 'Per caller', cap: `${sessionLimits.perCaller}`, window: 'One UTC day' },
    { tier: 'Consultant session', scope: 'Everyone together', cap: `${sessionLimits.globalPerDay}`, window: 'One UTC day' },
    { tier: 'Read (get_audit)', scope: 'Per caller', cap: `${readTierLimits.perCaller}`, window: readWindowLabel },
  ];
}
