import type { APIRoute } from 'astro';
import { createTools } from '../../lib/webmcp-tools.mjs';
import { TOOL } from '../../data/audit-copy.mjs';
import { WEBMCP_PAGE_TOOLS, WEBMCP_TOOL_NOTES, WEBMCP_VERIFIED } from '../../data/webmcp-catalog.mjs';

const throwingGetIndex = () => {
  throw new Error('tools.json reads tool definitions only; it must never execute a handler');
};

export function buildToolsPayload(base: string) {
  return {
    generated: new Date().toISOString(),
    docs: `${base}/webmcp/`,
    index: `${base}/webmcp/index.json`,
    verified: { date: WEBMCP_VERIFIED.iso, chrome: WEBMCP_VERIFIED.chrome },
    note:
      'An experiment, not a supported API. These tools are registered in the browser, on ' +
      'window.toolManager or on document.modelContext, so only an in-browser agent that implements WebMCP can call them. If you are ' +
      'reading this file rather than executing JavaScript on the live site, fetch the index URL ' +
      'above instead — it holds the same content these tools read.',
    tools: createTools(throwingGetIndex).map((tool) => {
      const notes = WEBMCP_TOOL_NOTES[tool.name as keyof typeof WEBMCP_TOOL_NOTES];
      return {
        name: tool.name,
        description: tool.description,
        kind: notes.kind,
        inputSchema: tool.inputSchema,
        outputSchema: tool.outputSchema,
        ...('annotations' in tool ? { annotations: tool.annotations } : {}),
        returns: notes.returns,
        example: notes.example,
        ...('notes' in notes ? { notes: notes.notes } : {}),
      };
    }),
    pageTools: WEBMCP_PAGE_TOOLS.map((tool) => ({
      name: tool.name,
      page: `${base}${tool.page}`,
      kind: tool.kind,
      declaredBy: tool.declaredBy,
      description: TOOL.description,
      returns: tool.returns,
      notes: tool.notes,
    })),
  };
}

export const GET: APIRoute = async ({ site }) => {
  const base = site!.toString().replace(/\/$/, '');

  return new Response(JSON.stringify(buildToolsPayload(base), null, 2), {
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
};
