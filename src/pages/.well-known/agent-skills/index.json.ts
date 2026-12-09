import type { APIRoute } from 'astro';
import index from '../../../data/agent-skills-index.json';

export const GET: APIRoute = () =>
  new Response(`${JSON.stringify(index, null, 2)}\n`, {
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
