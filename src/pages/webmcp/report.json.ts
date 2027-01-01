import type { APIRoute } from 'astro';
import { webMcpEndpoint } from '../../lib/webmcp-report-endpoint.mjs';

export const prerender = false;
const receive = webMcpEndpoint(process.env);
export const POST: APIRoute = ({ request }) => receive(request);
