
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

const HOSTED_VAULT = 'Steward hosted';

export function targetOf(spec: CredentialSpec): RotateTarget {
  return { ...STEWARD_TARGET, ...spec.target };
}

const GRAFANA_URL_ENV = 'STEWARD_GRAFANA_URL';

const apiKeyShape = (v: string): string | null =>
  /\s/.test(v) ? 'the key contains whitespace' : v.length < 20 ? 'the key is too short to be an API key' : null;

const startsWith = (prefix: string, what: string) => (v: string): string | null =>
  v.startsWith(prefix) ? apiKeyShape(v) : `expected ${what}, which starts with ${prefix}`;

const claudeKey: Omit<CredentialSpec, 'name'> = {
  issuer: 'manual',
  pasteLabel: 'the new Claude API key',
  manualSteps: [
    'Open the Claude Console, API keys, and choose Create key.',
    'Scope it to the workspace of the key it replaces, and give it the expiry date below.',
    'Copy the key once. The Console shows it only on creation.',
  ],
  retireSteps: ['Open the Claude Console, API keys, and delete the key you replaced.'],
  dated: true,
  verify: 'claude',
  verifyPlan: 'list one model with the new key. The call costs nothing.',
  verifyDone: 'Claude answered 200 on the new key',
  checkValue: startsWith('sk-ant-', 'a Claude API key'),
};

const temporalKey = (serviceAccount: string, keyDisplayName = serviceAccount): Omit<CredentialSpec, 'name'> => ({
  issuer: 'tcld',
  serviceAccount,
  keyDisplayName,
  pasteLabel: 'the new Temporal Cloud API key',
  manualSteps: [
    'Open Temporal Cloud, Settings, API keys, and choose Create API key.',
    `Owner: the ${serviceAccount} service account. Name: ${keyDisplayName}. Give it the expiry date below.`,
    'Copy the key once. Cloud shows it only on creation. The key id sits beside it in the list.',
  ],
  dated: true,
  verify: 'temporal-identity',
  verifyPlan: 'ask Temporal Cloud whose key it is, retrying up to two minutes.',
  verifyDone: 'Temporal Cloud answered 200 on the new key',
  checkValue: apiKeyShape,
});

const metricsCheck = {
  verify: 'action-usage',
  verifyPlan: 'call the metrics endpoint with the new key, retrying up to two minutes.',
  verifyDone: 'the metrics endpoint answered 200 on the new key',
};

const ALL: CredentialSpec[] = [
  { ...claudeKey, name: 'steward-pc-claude', envVar: 'ANTHROPIC_API_KEY' },
  {
    ...claudeKey,
    name: 'steward-railway-claude',
    target: { opVault: HOSTED_VAULT },
    railwayVariable: 'ANTHROPIC_API_KEY',
  },
  {
    ...claudeKey,
    name: 'consultant-claude',
    target: { opVault: HOSTED_VAULT, railwayService: 'consultant-worker', readyMarker: 'audit-consultant worker up' },
    railwayVariable: 'ANTHROPIC_API_KEY',
  },
  {
    ...temporalKey('steward-metrics'),
    ...metricsCheck,
    name: 'steward-temporal-metrics',
    envVar: 'TEMPORAL_METRICS_API_KEY',
    railwayVariable: 'TEMPORAL_METRICS_API_KEY',
    ready: { field: 'actionUsage', value: 'configured' },
  },
  {
    ...temporalKey('steward-metrics', 'grafana-cloud'),
    ...metricsCheck,
    name: 'grafana-temporal-metrics',
    target: { opVault: HOSTED_VAULT },
    handCopySteps: ['Open Grafana Cloud, the Temporal Cloud integration, and its scrape job.', 'Replace the API key with the new value and save.'],
  },
  { ...temporalKey('steward-read'), name: 'sessions-temporal-read', envVar: 'TEMPORAL_READ_ONLY_API_KEY' },
  {
    ...temporalKey('Argus-laptop'),
    name: 'argus-temporal',
    target: { opVault: HOSTED_VAULT },
    handCopySteps: ["On the machine that runs Argus, replace TEMPORAL_API_KEY in the env file Argus's verdict script reads."],
  },
  {
    name: 'sessions-grafana-read',
    needsVariable: GRAFANA_URL_ENV,
    issuer: 'manual',
    pasteLabel: 'the new Grafana token',
    manualSteps: [
      'Open Grafana, Administration, Users and access, Service accounts, and the account the sessions use.',
      'Choose Add service account token, and give it the expiry date below.',
      'Copy the token once. Grafana shows it only on creation.',
    ],
    retireSteps: ['On the same page in Grafana, delete the token you replaced.'],
    dated: true,
    verify: 'grafana',
    verifyPlan: `read the organisation's name from ${GRAFANA_URL_ENV} with the new token.`,
    verifyDone: 'Grafana answered 200 on the new token',
    checkValue: startsWith('glsa_', 'a Grafana service account token'),
  },
  {
    name: 'steward-healthchecks',
    envVar: 'STEWARD_HEALTHCHECK_BASE',
    railwayVariable: 'STEWARD_HEALTHCHECK_BASE',
    ready: { field: 'alerting', value: 'configured' },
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
    checkValue: (v) => (/^https:\/\/hc-ping\.com\/[A-Za-z0-9_-]+$/.test(v) ? null : 'expected https://hc-ping.com/<ping-key>, with no trailing slash'),
  },
];

export const CREDENTIALS: Record<string, CredentialSpec> = Object.fromEntries(ALL.map((spec) => [spec.name, spec]));

export function credentialNames(): string[] {
  return Object.keys(CREDENTIALS);
}

async function expectOk(service: string, url: string, headers: Record<string, string>): Promise<void> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
  await res.body?.cancel();
  if (!res.ok) throw new Error(`${service} answered ${res.status}`);
}

export const STEWARD_VERIFIERS: Record<string, (value: string) => Promise<void>> = {
  'action-usage': async (key) => {
    await sampleActionUsage(NAMESPACE, key);
  },
  claude: (key) => expectOk('Claude', 'https://api.anthropic.com/v1/models?limit=1', { 'x-api-key': key, 'anthropic-version': '2023-06-01' }),
  'temporal-identity': (key) => expectOk('Temporal Cloud', 'https://saas-api.tmprl.cloud/cloud/current-identity', { authorization: `Bearer ${key}` }),
  grafana: (token) =>
    expectOk('Grafana', `${(process.env[GRAFANA_URL_ENV] ?? '').replace(/\/+$/, '')}/api/org`, { authorization: `Bearer ${token}` }),
  'ping-base': async (base) => {
    const url = `${base.replace(/\/+$/, '')}/${healthCheckSlug('run-shape')}/log`;
    const res = await fetch(url, { method: 'POST', body: 'steward credential rotate: new ping base verified', signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`the alerting service answered ${res.status}`);
  },
};
