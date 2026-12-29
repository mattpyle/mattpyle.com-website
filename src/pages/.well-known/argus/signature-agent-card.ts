import type { APIRoute } from 'astro';
import { buildArgusSignatureAgentCard } from '../../../lib/argus-identity.mjs';

export const GET: APIRoute = ({ site }) =>
  new Response(`${JSON.stringify(buildArgusSignatureAgentCard(site!.toString()), null, 2)}\n`, {
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
