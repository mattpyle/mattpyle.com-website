import type { APIRoute } from 'astro';
import {
  BLOCKED_REASON_MARKERS,
  RUN_FAILURE_MARKERS,
  normaliseTarget,
  renderMarkdownSummary,
} from '@mattpyle/steward/agent-audit/fast';
import { originFor } from '../lib/mcp-audit-server.mjs';
import { classifyRunFailure } from '../lib/audit-report.mjs';
import { canonicalAuditRedirect } from '../lib/audit-canonical.mjs';
import { CANONICAL, auditMarkdownDocument } from '../lib/audit-markdown.mjs';
import { readStoredAudit } from '../lib/audit-stored';

export const prerender = false;

const FAILURE_MARKERS = { ...RUN_FAILURE_MARKERS, ...BLOCKED_REASON_MARKERS };

export const GET: APIRoute = async ({ url }) => {
  const canonical = canonicalAuditRedirect(url);
  if (canonical) return new Response(null, { status: 308, headers: { Location: canonical } });

  const now = new Date();
  const asked = url.searchParams.get('url');

  let origin = '';
  if (asked) {
    try {
      origin = originFor(asked, normaliseTarget);
    } catch {
      origin = '';
    }
  }

  const audit = asked && origin ? (await readStoredAudit({ asked, origin, env: process.env, now })).audit : null;

  const { body, maxAge } = auditMarkdownDocument({
    asked,
    origin,
    audit,
    failed: audit !== null && classifyRunFailure(audit, FAILURE_MARKERS) !== null,
    renderSummary: renderMarkdownSummary,
    now,
  });

  return new Response(body, {
    headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      Link: `<${CANONICAL}>; rel="canonical"`,
      'Cache-Control': `public, s-maxage=${maxAge}, stale-while-revalidate=60`,
      Vary: 'Accept',
    },
  });
};
