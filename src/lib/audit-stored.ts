import { normaliseTarget, type AuditResult } from '@mattpyle/steward/agent-audit/fast';
import { runKeyFor } from './mcp-audit-server.mjs';
import { getClient, withDeadline } from './mcp-temporal.mjs';
import { readPointer } from './audit-pointer.mjs';
import { reportFixture } from './audit-fixture.mjs';

export type Env = Record<string, string | undefined>;

export type StoredAudit = { readonly audit: AuditResult | null; readonly readFailure: string | null };

const RESULT_DEADLINE_MS = 5_000;

async function readActivityResult(activityId: string): Promise<StoredAudit> {
  try {
    const client = await getClient();
    const audit: AuditResult = await withDeadline(
      client.activity.getHandle(activityId).result(),
      RESULT_DEADLINE_MS,
      'the audit worker'
    );
    return { audit, readFailure: null };
  } catch (err) {
    return { audit: null, readFailure: err instanceof Error ? err.message : 'error' };
  }
}

export async function readStoredAudit({
  asked,
  origin,
  env,
  now,
}: {
  asked: string;
  origin: string;
  env: Env;
  now: Date;
}): Promise<StoredAudit> {
  const fixture = reportFixture({ env, now, origin });
  if (fixture) return { audit: fixture as AuditResult, readFailure: null };
  const pointer = await readPointer({ origin: runKeyFor(asked, normaliseTarget), env });
  if (!pointer) return { audit: null, readFailure: null };
  if (pointer.report) return { audit: pointer.report as AuditResult, readFailure: null };
  return readActivityResult(pointer.activityId!);
}
