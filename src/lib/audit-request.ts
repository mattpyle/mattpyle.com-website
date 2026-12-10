import {
  BLOCKED_REASON_MARKERS,
  RUN_FAILURE_MARKERS,
  normaliseTarget,
} from '@mattpyle/steward/agent-audit/fast';
import { originFor, runKeyFor } from './mcp-audit-server.mjs';
import { createSiteFastAudit } from './fast-audit.mjs';
import { FastAuditFailed } from './mcp-fast-standalone.mjs';
import { checkRateLimit, clientIpFrom } from './mcp-rate-limit.mjs';
import { writeRunPointer } from './audit-pointer.mjs';
import { readStoredAudit } from './audit-stored';
import { classifyRunFailure, formatTime, reportView, secondsLeftInHour } from './audit-report.mjs';
import { CANCELLED_RETRY_AFTER_SECONDS, PAGE_SEO_TITLE, errorView } from '../data/audit-copy.mjs';
import { canonicalAuditRedirect } from './audit-canonical.mjs';
import { markdownSiblingFor } from './markdown-negotiation.mjs';

import type { Env } from './audit-stored';

export type AuditLogLine = {
  readonly path: '/audit' | '/mcp';
  readonly http?: 'GET' | 'POST';
  readonly outcome: string;
  readonly status?: number;
  readonly retryAfter?: number;
  readonly origin?: string;
  readonly auditPath?: string;
  readonly ms?: number;
  readonly reason?: string;
};

export type ReportView = ReturnType<typeof reportView>;
export type ErrorView = ReturnType<typeof errorView>;
export type BadAddressView = ErrorView & { readonly kind: 'bad-address' };

export type AuditHead = {
  readonly seoTitle: string;
  readonly noindex: boolean;
  readonly markdownAlternate: string | undefined;
};

export type AuditHeaders = {
  readonly 'Cache-Control'?: string;
  readonly 'Retry-After'?: string;
};

type Rendered<View> = {
  readonly kind: 'page';
  readonly status: number;
  readonly headers: AuditHeaders;
  readonly head: AuditHead;
  readonly view: View;
};

type Redirect<Status extends 303 | 308> = {
  readonly kind: 'redirect';
  readonly status: Status;
  readonly location: string;
};

export type ReadView = {
  readonly address: string;
  readonly report: ReportView | null;
  readonly failure: BadAddressView | null;
};

export type PostView = {
  readonly address: string;
  readonly report: null;
  readonly failure: ErrorView;
};

export type ReadResult = Redirect<308> | Rendered<ReadView>;
export type PostResult = Redirect<303> | Rendered<PostView>;
export type AuditResult = ReadResult | PostResult;

const FAILURE_MARKERS = { ...RUN_FAILURE_MARKERS, ...BLOCKED_REASON_MARKERS };

const FORM_CACHE = 'public, s-maxage=3600, stale-while-revalidate=60';

export function formatLogLine(line: AuditLogLine): string {
  return `[audit] ${Object.entries(line)
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
    .join(' ')}`;
}

function printAuditLine(line: AuditLogLine) {
  console.log(formatLogLine(line));
}

function runnerLine(fields: Record<string, string | number>): AuditLogLine {
  return {
    path: '/mcp',
    outcome: String(fields.outcome ?? ''),
    ...(fields.reason === undefined ? {} : { reason: String(fields.reason) }),
  };
}

const runAudit = createSiteFastAudit({ log: (fields) => printAuditLine(runnerLine(fields)) });

function originOrNull(address: string): string | null {
  try {
    return originFor(address, normaliseTarget);
  } catch {
    return null;
  }
}

function headFor(report: ReportView | null, failure: ErrorView | null, markdownQuery: string): AuditHead {
  const sibling = markdownSiblingFor('/audit/');
  return {
    seoTitle: report ? `Audit of ${new URL(report.origin).host}` : failure ? failure.title : PAGE_SEO_TITLE,
    noindex: Boolean(report),
    markdownAlternate: sibling ? `${sibling}${markdownQuery}` : undefined,
  };
}

function badAddress(): BadAddressView {
  return errorView('bad-address') as BadAddressView;
}

async function readRequest({ url, env, now }: { url: URL; env: Env; now: Date }): Promise<ReadResult> {
  const canonical = canonicalAuditRedirect(url);
  if (canonical) return { kind: 'redirect', status: 308, location: canonical };

  const asked = url.searchParams.get('url');
  if (!asked) {
    return {
      kind: 'page',
      status: 200,
      headers: { 'Cache-Control': FORM_CACHE },
      head: headFor(null, null, ''),
      view: { address: '', report: null, failure: null },
    };
  }

  const markdownQuery = `?url=${encodeURIComponent(asked)}`;
  const origin = originOrNull(asked);
  if (!origin) {
    const failure = badAddress();
    printAuditLine({ path: '/audit', http: 'GET', outcome: 'bad-address', status: 400 });
    return {
      kind: 'page',
      status: failure.status,
      headers: {},
      head: headFor(null, failure, markdownQuery),
      view: { address: asked, report: null, failure },
    };
  }

  const stored = await readStoredAudit({ asked, origin, env, now });
  if (stored.readFailure !== null) {
    printAuditLine({ path: '/audit', outcome: 'result-read-failed', reason: stored.readFailure });
  }
  if (stored.expired) printAuditLine({ path: '/audit', outcome: 'result-expired', origin });

  if (stored.audit) {
    const report = reportView(stored.audit, now);
    printAuditLine({ path: '/audit', http: 'GET', outcome: 'report', origin });
    return {
      kind: 'page',
      status: 200,
      headers: { 'Cache-Control': `public, s-maxage=${secondsLeftInHour(now)}, stale-while-revalidate=60` },
      head: headFor(report, null, markdownQuery),
      view: { address: asked, report, failure: null },
    };
  }

  printAuditLine({ path: '/audit', http: 'GET', outcome: 'no-report', origin });
  return {
    kind: 'page',
    status: 200,
    headers: {},
    head: headFor(null, null, markdownQuery),
    view: { address: asked, report: null, failure: null },
  };
}

function refusedPost(address: string, failure: ErrorView, headers: AuditHeaders = {}): Rendered<PostView> {
  return {
    kind: 'page',
    status: failure.status,
    headers,
    head: headFor(null, failure, ''),
    view: { address, report: null, failure },
  };
}

export function runFailureView(
  err: unknown,
  { address, origin }: { address: string; origin: string }
): Rendered<PostView> {
  if (!(err instanceof FastAuditFailed)) throw err;
  const headers: AuditHeaders =
    err.kind === 'cancelled' ? { 'Retry-After': String(CANCELLED_RETRY_AFTER_SECONDS) } : {};
  return refusedPost(address, errorView(err.kind, { origin }), headers);
}

async function postRequest({ request, env, now }: { request: Request; env: Env; now: Date }): Promise<PostResult> {
  const form = await request.formData();
  const address = String(form.get('url') ?? '').trim();

  const verdict = await checkRateLimit({ ip: clientIpFrom(request.headers), tier: 'fast', env });
  if (!verdict.allowed) {
    const retryAt = new Date(now.getTime() + verdict.retryAfterSeconds * 1000);
    const failure = errorView('rate-limited', { time: `${formatTime(retryAt)} UTC` });
    printAuditLine({
      path: '/audit',
      http: 'POST',
      outcome: `rate-limited/${verdict.scope}`,
      status: 429,
      retryAfter: verdict.retryAfterSeconds,
    });
    return refusedPost(address, failure, { 'Retry-After': String(verdict.retryAfterSeconds) });
  }

  const origin = originOrNull(address);
  if (!origin) {
    printAuditLine({ path: '/audit', http: 'POST', outcome: 'bad-address', status: 400 });
    return refusedPost(address, badAddress());
  }

  const started = Date.now();
  const runKey = runKeyFor(address, normaliseTarget);
  let audit;
  try {
    audit = await runAudit(address, { fresh: false, origin: runKey });
  } catch (err) {
    const failed = runFailureView(err, { address, origin });
    printAuditLine({ path: '/audit', http: 'POST', outcome: `run/${failed.view.failure.kind}`, auditPath: 'error', ms: Date.now() - started });
    return failed;
  }
  const kind = classifyRunFailure(audit, FAILURE_MARKERS);
  printAuditLine({
    path: '/audit',
    http: 'POST',
    outcome: kind ? `run/${kind}` : 'run/ok',
    auditPath: String(audit.tool?.path ?? 'unknown'),
    ms: Date.now() - started,
  });

  if (kind) return refusedPost(address, errorView(kind, { origin }));

  const written = await writeRunPointer({ runKey, audit, env });
  if (!written.ok) printAuditLine({ path: '/audit', outcome: 'pointer-write-failed', reason: written.reason ?? 'error' });

  return { kind: 'redirect', status: 303, location: `/audit/?url=${encodeURIComponent(runKey)}` };
}

export function auditRequest({
  request,
  url,
  env,
  now,
}: {
  request: Request;
  url: URL;
  env: Env;
  now: Date;
}): Promise<AuditResult> {
  return request.method === 'POST' ? postRequest({ request, env, now }) : readRequest({ url, env, now });
}
