const ENTRY_PATHS = [
  '/a2a',
  '/mcp',
  '/llms.txt',
  '/llms-full.txt',
  '/agents.md',
  '/',
  '/webmcp/',
  '/webmcp/index.json',
  '/.well-known/agent-skills/index.json',
  '/rss.xml',
  '/changelog/rss.xml',
];

/**
 * @param {{ name: string, url: string, description: string }[]} surfaces
 * @returns {{ name: string, url: string, summary: string }[]}
 */
export function agentEntryPoints(surfaces) {
  return ENTRY_PATHS.map((path) => {
    const surface = surfaces.find(({ url }) => new URL(url).pathname === path);
    if (!surface) throw new Error(`no agent surface at ${path}`);
    return { name: surface.name, url: surface.url, summary: surface.description };
  });
}
