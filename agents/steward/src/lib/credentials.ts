import { NAMESPACE, WORKER_READY_LOG } from '../config.js';
import { sampleActionUsage } from './action-usage.js';
import { healthCheckSlug } from './run-health.js';
import type { CredentialSpec, RotateTarget } from './credential-rotate.js';

export const STEWARD_TARGET: RotateTarget = {
  railwayProject: 'mattpyle.com-website',
  railwayService: 'steward-audit-worker',
  railwayEnvironment: 'production',
  opVault: 'Steward',
  readyMarker: WORKER_READY_LOG,
};

export const CREDENTIALS: Record<string, CredentialSpec> = {
  'temporal-metrics': {
    name: 'temporal-metrics',
    envVar: 'TEMPORAL_METRICS_API_KEY',
    opItem: 'steward-temporal-metrics',
    railwayVariable: 'TEMPORAL_METRICS_API_KEY',
    issuer: 'tcld',
    serviceAccount: 'steward-metrics',
    keyDisplayName: 'steward-metrics',
    pasteLabel: 'the new metrics API key',
    manualSteps: [
      'Open Temporal Cloud, Settings, API keys, and choose Create API key.',
      'Owner: the steward-metrics service account. Set the expiry to match the duration above.',
      'Copy the key once. Cloud shows it only on creation. The key id sits beside it in the list.',
    ],
    dated: true,
    verify: 'action-usage',
    verifyPlan: 'call the metrics endpoint with the new key, retrying up to two minutes.',
    verifyDone: 'the metrics endpoint answered 200 on the new key',
    readyField: 'actionUsage',
    readyValue: 'configured',
    checkValue: (v) => (/\s/.test(v) ? 'the key contains whitespace' : v.length < 20 ? 'the key is too short to be an API key' : null),
  },
  'healthcheck-base': {
    name: 'healthcheck-base',
    envVar: 'STEWARD_HEALTHCHECK_BASE',
    opItem: 'steward-healthchecks-ping',
    railwayVariable: 'STEWARD_HEALTHCHECK_BASE',
    issuer: 'manual',
    pasteLabel: 'the new ping base (https://hc-ping.com/<ping-key>)',
    manualSteps: [
      'Open healthchecks.io, the project Settings page, and regenerate the ping key.',
      'Copy the project ping URL. It reads https://hc-ping.com/<ping-key>, with no trailing slash.',
    ],
    dated: false,
    verify: 'ping-base',
    verifyPlan: "send one /log ping to the new base. It changes no check's state.",
    verifyDone: 'a /log ping to the new base was accepted',
    readyField: 'alerting',
    readyValue: 'configured',
    checkValue: (v) => (/^https:\/\/hc-ping\.com\/[A-Za-z0-9_-]+$/.test(v) ? null : 'expected https://hc-ping.com/<ping-key>, with no trailing slash'),
  },
};

export function credentialNames(): string[] {
  return Object.keys(CREDENTIALS);
}

export const STEWARD_VERIFIERS: Record<string, (value: string) => Promise<void>> = {
  'action-usage': async (key) => {
    await sampleActionUsage(NAMESPACE, key);
  },
  'ping-base': async (base) => {
    const url = `${base.replace(/\/+$/, '')}/${healthCheckSlug('run-shape')}/log`;
    const res = await fetch(url, { method: 'POST', body: 'steward credential rotate: new ping base verified', signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`the alerting service answered ${res.status}`);
  },
};
