import { capsFromEnv, type Caps } from './caps.js';

export const DEFAULT_TASK_QUEUE = 'audit-consultant';
export const DEFAULT_MCP_URL = 'https://www.mattpyle.com/mcp';

// platform: Railway kills the container RAILWAY_DEPLOYMENT_DRAINING_SECONDS after it asks it to stop, 0 when unset, so that variable must exceed the force time.
export const SHUTDOWN = { shutdownGraceTime: '60 seconds', shutdownForceTime: '75 seconds' } as const;

export interface Config {
  temporal: { address: string; namespace: string; apiKey: string | undefined };
  taskQueue: string;
  model: string | null;
  anthropicApiKey: string;
  mcpUrl: URL;
  caps: Caps;
}

export type ConfigResult = { ok: true; config: Config } | { ok: false; problems: string[] };

export function readConfig(env: Record<string, string | undefined>): ConfigResult {
  const problems: string[] = [];
  const need = (name: string): string => {
    const v = env[name]?.trim();
    if (!v) problems.push(`${name} is not set`);
    return v ?? '';
  };

  const address = need('TEMPORAL_ADDRESS');
  const namespace = need('TEMPORAL_NAMESPACE');
  const anthropicApiKey = need('ANTHROPIC_API_KEY');

  let mcpUrl: URL | undefined;
  const rawUrl = env.CONSULTANT_MCP_URL?.trim() || DEFAULT_MCP_URL;
  try {
    mcpUrl = new URL(rawUrl);
    if (mcpUrl.protocol !== 'https:') problems.push('CONSULTANT_MCP_URL must be an https: URL');
  } catch {
    problems.push('CONSULTANT_MCP_URL is not a URL');
  }

  let caps: Caps | undefined;
  try {
    caps = capsFromEnv(env);
  } catch (err) {
    problems.push(`a CONSULTANT_CAP_ value is invalid: ${err instanceof Error ? err.message.split('\n')[0] : 'unknown'}`);
  }

  if (problems.length > 0 || !mcpUrl || !caps) return { ok: false, problems };
  return {
    ok: true,
    config: {
      temporal: { address, namespace, apiKey: env.TEMPORAL_API_KEY?.trim() || undefined },
      taskQueue: env.CONSULTANT_TASK_QUEUE?.trim() || DEFAULT_TASK_QUEUE,
      model: env.CONSULTANT_MODEL?.trim() || null,
      anthropicApiKey,
      mcpUrl,
      caps,
    },
  };
}
