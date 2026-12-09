export const TEST_GUARDED_VARIABLES: readonly string[] = [
  'STEWARD_GITHUB_APP_ID',
  'STEWARD_GITHUB_APP_PRIVATE_KEY',
  'STEWARD_GITHUB_APP_INSTALLATION_ID',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'VERCEL_AUTOMATION_BYPASS_SECRET',
  'STEWARD_WEB_BOT_AUTH_KEY',
  'STEWARD_HEALTHCHECK_BASE',
  'TEMPORAL_API_KEY',
  'TEMPORAL_METRICS_API_KEY',
  'TEMPORAL_READ_ONLY_API_KEY',
];

export const TEST_GUARD_MARKER = 'STEWARD_TEST_CREDENTIALS_BLANKED';

const TEST_FILE = /\.test\.[cm]?[jt]s$/;

export interface ProcessShape {
  argv: readonly string[];
  execArgv: readonly string[];
  env: Record<string, string | undefined>;
}

export function isTestProcess(p: ProcessShape): boolean {
  if ((p.env.NODE_TEST_CONTEXT ?? '') !== '') return true;
  if (p.execArgv.includes('--test')) return true;
  return TEST_FILE.test(p.argv[1] ?? '');
}

export function guardTestCredentials(p: ProcessShape = process): boolean {
  if (!isTestProcess(p)) return false;
  if (p.env[TEST_GUARD_MARKER] !== '1') {
    for (const name of TEST_GUARDED_VARIABLES) p.env[name] = '';
    p.env[TEST_GUARD_MARKER] = '1';
  }
  return true;
}
