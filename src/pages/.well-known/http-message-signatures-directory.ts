import type { APIRoute } from 'astro';
import { DIRECTORY_MEDIA_TYPE, buildDirectory } from '../../lib/steward-identity.mjs';

export const GET: APIRoute = () =>
  new Response(`${JSON.stringify(buildDirectory(), null, 2)}\n`, {
    headers: { 'Content-Type': DIRECTORY_MEDIA_TYPE },
  });
