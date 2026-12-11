import { defineMiddleware } from 'astro:middleware';

const FRAME_ANCESTORS = "frame-ancestors 'none'";

export const onRequest = defineMiddleware(async (context, next) => {
  const response = await next();
  if (context.isPrerendered) return response;
  const policy = response.headers.get('content-security-policy');
  if (policy && !/(^|;)\s*frame-ancestors\s/.test(policy)) {
    response.headers.set('content-security-policy', `${policy.replace(/;?\s*$/, '')}; ${FRAME_ANCESTORS}`);
  }
  return response;
});
