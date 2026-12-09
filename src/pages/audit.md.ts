import type { APIRoute } from 'astro';
import {
  BLOCKED_REASON_MARKERS,
  RUN_FAILURE_MARKERS,
  normaliseTarget,
  renderMarkdownSummary,
} from '@mattpyle/steward/agent-audit/fast';
import { originFor, runKeyFor } from '../lib/mcp-audit-server.mjs';
import { readPointer } from '../lib/audit-pointer.mjs';
import { classifyRunFailure } from '../lib/audit-report.mjs';
import { canonicalAuditRedirect } from '../lib/audit-canonical.mjs';
import { CANONICAL, auditMarkdownDocument } from '../lib/audit-markdown.mjs';
import { reportFixture } from '../lib/audit-fixture.mjs';
import { getClient, withDeadline } from '../lib/mcp-temporal.mjs';

export const prerender = false;

const RESULT_DEADLINE_MS = 5_000;

const FAILURE_MARKERS = { ...RUN_FAILURE_MARKERS, ...BLOCKED_REASON_MARKERS };

async function readActivityResult(activityId: string) {
  try {
    const client = await getClient();
    return await withDeadline(
      client.activity.getHandle(activityId).result(),
      RESULT_DEADLINE_MS,
      'the audit worker'
    );
  } catch {
    return null;
  }
}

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

  const audit = !origin
    ? null
    : (reportFixture({ env: process.env, now, origin }) ??
      (await (async () => {
        const pointer = await readPointer({ origin: runKeyFor(asked!, normaliseTarget) });
        if (!pointer) return null;
        return pointer.report ?? (await readActivityResult(pointer.activityId!));
      })()));

  const { body, maxAge } = auditMarkdownDocument({
    asked,
    origin,
    audit,
    failed: Boolean(audit) && classifyRunFailure(audit, FAILURE_MARKERS) !== null,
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
