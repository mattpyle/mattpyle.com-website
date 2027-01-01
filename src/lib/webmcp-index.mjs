export function createIndexLoader() {
  /** @type {Promise<import('./webmcp-tools.mjs').WebmcpIndex> | undefined} */
  let pending;

  async function load() {
    const signal = AbortSignal.timeout(5000);
    try {
      const response = await fetch('/webmcp/index.json', { signal });
      if (!response.ok) throw new Error('WebMCP index unavailable');
      const index = await response.json();
      if (!index?.site || !Array.isArray(index.writing) || !Array.isArray(index.projects)) {
        throw new Error('Invalid WebMCP index');
      }
      return index;
    } catch (error) {
      if (signal.aborted) throw new Error('WebMCP index timed out. Try again.', { cause: error });
      throw error;
    }
  }

  return () => {
    pending ??= load().catch((error) => {
      pending = undefined;
      throw error;
    });
    return pending;
  };
}
