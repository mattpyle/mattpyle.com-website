import type { APIRoute } from 'astro';
import { buildArgusDirectory } from '../../../lib/argus-identity.mjs';
import { DIRECTORY_MEDIA_TYPE } from '../../../lib/steward-identity.mjs';

export const GET: APIRoute = () =>
  new Response(`${JSON.stringify(buildArgusDirectory(), null, 2)}\n`, {
    headers: { 'Content-Type': DIRECTORY_MEDIA_TYPE },
  });
