import { normaliseTarget, type AuditResult } from '@mattpyle/steward/agent-audit/fast';
import { runKeyFor } from './mcp-audit-server.mjs';
import { readPointer } from './audit-pointer.mjs';
import { reportFixture } from './audit-fixture.mjs';

export type Env = Record<string, string | undefined>;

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
}): Promise<AuditResult | null> {
  const fixture = reportFixture({ env, now, origin });
  if (fixture) return fixture as AuditResult;
  const pointer = await readPointer({ origin: runKeyFor(asked, normaliseTarget), env });
  return pointer ? (pointer.report as AuditResult) : null;
}
