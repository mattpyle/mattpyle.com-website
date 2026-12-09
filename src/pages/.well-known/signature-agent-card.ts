import type { APIRoute } from 'astro';
import { buildSignatureAgentCard } from '../../lib/steward-identity.mjs';

export const GET: APIRoute = ({ site }) =>
  new Response(`${JSON.stringify(buildSignatureAgentCard(site!.toString()), null, 2)}\n`, {
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
