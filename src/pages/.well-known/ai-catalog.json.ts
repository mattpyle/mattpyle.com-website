import type { APIRoute } from 'astro';
import { aiCatalogFrom } from '../../lib/ai-catalog.mjs';
import { readArdManifest } from '../../lib/site-facts.mjs';

export const GET: APIRoute = () =>
  new Response(`${JSON.stringify(aiCatalogFrom(readArdManifest(process.cwd())), null, 2)}\n`, {
    headers: { 'Content-Type': 'application/ai-catalog+json; charset=utf-8' },
  });
