export function createIndexLoader() {
  /** @type {Promise<import('./webmcp-tools.mjs').WebmcpIndex> | undefined} */
  let pending;

  async function load() {
    const response = await fetch('/webmcp/index.json');
    if (!response.ok) throw new Error('WebMCP index unavailable');
    const index = await response.json();
    if (!index?.site || !Array.isArray(index.writing) || !Array.isArray(index.projects)) {
      throw new Error('Invalid WebMCP index');
    }
    return index;
  }

  return () => {
    pending ??= load().catch((error) => {
      pending = undefined;
      throw error;
    });
    return pending;
  };
}
