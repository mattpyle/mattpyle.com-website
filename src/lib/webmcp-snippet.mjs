/**
 * @param {string} name
 * @param {Record<string, unknown>} [args]
 * @returns {string}
 */
export function buildToolSnippet(name, args = {}) {
  const literal = JSON.stringify(args ?? {});
  return [
    `const tool = (await document.modelContext.getTools()).find(t => t.name === '${name}');`,
    `await document.modelContext.executeTool(tool, ${literal});`,
  ].join('\n');
}
