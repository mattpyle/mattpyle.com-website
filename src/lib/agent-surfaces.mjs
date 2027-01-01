export const AGENT_SURFACE_PATHS = [
  '/llms.txt',
  '/llms-full.txt',
  '/agents.md',
  '/robots.txt',
  '/webmcp/tools.json',
  '/webmcp/index.json',
  '/mcp/server-card',
  '/sitemap-index.xml',
  '/sitemap-0.xml',
];

const EXACT = new Set(AGENT_SURFACE_PATHS);

export const WELL_KNOWN_PREFIX = '/.well-known/';

export const WELL_KNOWN_SURFACE_PATHS = [
  '/.well-known/agent-card.json',
  '/.well-known/mcp-server',
  '/.well-known/ard.json',
  '/.well-known/ai-catalog.json',
  '/.well-known/mcp/server-card.json',
  '/.well-known/poppy.json',
  '/.well-known/agent-skills/index.json',
  '/.well-known/agent-skills/implement-markdown-negotiation/SKILL.md',
  '/.well-known/agent-skills/using-mattpyle-com/SKILL.md',
  '/.well-known/http-message-signatures-directory',
  '/.well-known/signature-agent-card',
  '/.well-known/argus/http-message-signatures-directory',
  '/.well-known/argus/signature-agent-card',
];

function normalize(pathname) {
  if (pathname.length > 1 && pathname.endsWith('/')) return pathname.slice(0, -1);
  return pathname;
}

export function isAgentSurface(pathname) {
  const path = normalize(pathname);
  return EXACT.has(path) || path.startsWith(WELL_KNOWN_PREFIX);
}

export function formatLogLine(tag, fields) {
  return `[${tag}] ${Object.entries(fields)
    .map(([key, value]) => `${key}=${JSON.stringify(value ?? '')}`)
    .join(' ')}`;
}

export function formatSurfaceLine({ path, ua, accept }) {
  return formatLogLine('agent-surface', { path, ua: ua ?? '', accept: accept ?? '' });
}
