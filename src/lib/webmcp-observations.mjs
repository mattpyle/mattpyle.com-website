import { observationId, observationWriter } from './observation-writer.mjs';

const collections = new Map([
  ['search_content', 'results'], ['get_recent_writing', 'posts'], ['list_related_sites', 'sites'],
]);

/** @param {number} size */
function bucket(size) {
  return size === 0 ? '0' : size === 1 ? '1' : size <= 5 ? '2-5' : '6+';
}

/** @param {(row: object) => unknown} sink */
export function createWebMcpObserver(sink) {
  const write = observationWriter(sink);
  /** @type {string | undefined} */
  let documentRef;
  /**
   * @param {string} tool
   * @param {(args?: any) => Promise<any>} execute
   */
  return (tool, execute) => {
    const collection = collections.get(tool);
    if (!collection && tool !== 'describe_site') return execute;
    return async (/** @type {any} */ args) => {
      const started = performance.now();
      let result;
      try {
        result = await execute(args);
        return result;
      } finally {
        void write(started, () => {
          documentRef ??= 'doc-' + observationId();
          const size = result && collection ? result[collection].length : null;
          const empty = result && tool === 'search_content' && !Object.hasOwn(result, 'corpus') ? 'blank' : 'empty';
          const outcome = !result ? 'exception' : size === 0 ? empty : 'success';
          return { source: 'webmcp', documentRef, tool, outcome, resultBucket: size === null ? null : bucket(size) };
        });
      }
    };
  };
}
