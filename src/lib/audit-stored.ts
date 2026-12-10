import { normaliseTarget, type AuditResult } from '@mattpyle/steward/agent-audit/fast';
import { runKeyFor } from './mcp-audit-server.mjs';
import { ActivityNotFoundError } from '@temporalio/client';
import { getClient } from './mcp-temporal.mjs';
import { readPointer } from './audit-pointer.mjs';
import { reportFixture } from './audit-fixture.mjs';

export type Env = Record<string, string | undefined>;

export type StoredAudit = {
  readonly audit: AuditResult | null;
  readonly readFailure: string | null;
  readonly expired?: true;
};

type ResultClient = {
  withDeadline<R>(deadline: Date, fn: () => Promise<R>): Promise<R>;
  activity: { getHandle(activityId: string): { result(): Promise<AuditResult> } };
};

const RESULT_DEADLINE_MS = 5_000;

export async function readActivityResult(
  activityId: string,
  connect: () => Promise<ResultClient> = getClient,
  now: () => number = Date.now
): Promise<StoredAudit> {
  try {
    const client = await connect();
    const deadline = new Date(now() + RESULT_DEADLINE_MS);
    const audit = await client.withDeadline(deadline, () => client.activity.getHandle(activityId).result());
    return { audit, readFailure: null };
  } catch (err) {
    if (err instanceof ActivityNotFoundError) return { audit: null, readFailure: null, expired: true };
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
