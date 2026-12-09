export type WorkerRole = 'default' | 'public';

export const WORKER_ROLE_ENV = 'STEWARD_WORKER_ROLE';

export function parseWorkerRole(env: Record<string, string | undefined>): WorkerRole {
  const raw = (env[WORKER_ROLE_ENV] ?? '').trim();
  if (raw === '' || raw === 'default') return 'default';
  if (raw === 'public') return 'public';
  throw new Error(`${WORKER_ROLE_ENV} must be "public" or "default" (or unset); got a value that is neither.`);
}

export const PUBLIC_ROLE_ALLOWED_CREDENTIALS: readonly string[] = [
  'TEMPORAL_API_KEY',
  'STEWARD_WEB_BOT_AUTH_KEY',
  'STEWARD_METRICS_OTLP_URL',
  'STEWARD_METRICS_OTLP_USER',
  'STEWARD_METRICS_OTLP_TOKEN',
];

export const PUBLIC_ROLE_REFUSED_CREDENTIALS: readonly string[] = [
  'STEWARD_GITHUB_APP_ID',
  'STEWARD_GITHUB_APP_PRIVATE_KEY',
  'STEWARD_GITHUB_APP_INSTALLATION_ID',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'TEMPORAL_METRICS_API_KEY',
  'TEMPORAL_READ_ONLY_API_KEY',
  'VERCEL_AUTOMATION_BYPASS_SECRET',
];

export function presentRefusedCredentials(env: Record<string, string | undefined>): string[] {
  return PUBLIC_ROLE_REFUSED_CREDENTIALS.filter((name) => (env[name] ?? '') !== '');
}

export function assertPublicRoleEnvironment(env: Record<string, string | undefined>): void {
  const present = presentRefusedCredentials(env);
  if (present.length === 0) return;
  throw new Error(
    `${WORKER_ROLE_ENV}=public refuses to start: ${present.join(', ')} ${present.length === 1 ? 'is' : 'are'} set. ` +
      'The public-audit worker renders pages that strangers choose and must hold no credential that writes to ' +
      "GitHub or reaches the findings loop. Remove the variable from this service's environment and redeploy.",
  );
}
