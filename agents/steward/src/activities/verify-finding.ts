import { ApplicationFailure, Context } from '@temporalio/activity';
import { PROD_ORIGIN } from '../config.js';
import { AUDIT_USER_AGENT } from '../lib/agent-audit/safe-fetch.js';
import { signerFromEnv } from '../lib/agent-audit/request-signing.js';
import { stewardFetch } from '../lib/agent-audit/signed-fetch.js';
import { openChromeProbe } from '../lib/chrome-probe.js';
import { log } from '../lib/logger.js';
import { withHeartbeat } from './heartbeat.js';
import {
  CheckBroken,
  CheckDisallowed,
  bypassFetch,
  onOrigin,
  runChecks,
  type CheckRunner,
  type VerifyCheck,
  type VerifyCheckResult,
} from '../lib/verify-checks.js';

export const BYPASS_SECRET_ENV = 'VERCEL_AUTOMATION_BYPASS_SECRET';

export interface RunFindingChecksInput {
  key: string;
  checks: VerifyCheck[];
  previewOrigin?: string | null;
}

export interface RunFindingChecksResult {
  ranAt: string;
  passed: boolean;
  results: VerifyCheckResult[];
}

export async function runFindingChecks(
  input: RunFindingChecksInput,
  runner: Partial<CheckRunner> = {},
): Promise<RunFindingChecksResult> {
  if (input.previewOrigin === null) {
    throw ApplicationFailure.nonRetryable('No preview was built, so there is no origin to check. Production is not measured in its place.', 'PreviewNotBuilt');
  }
  let checks = input.checks;
  const signer = signerFromEnv();
  const signedFetch = stewardFetch(runner.fetch ?? fetch, signer);
  let preview: Partial<CheckRunner> = {};
  if (input.previewOrigin) {
    const secret = process.env[BYPASS_SECRET_ENV];
    if (!secret) {
      throw ApplicationFailure.nonRetryable(
        `${BYPASS_SECRET_ENV} is not set on the worker, so the preview cannot be fetched past Vercel Authentication.`,
        'PreviewBypassMissing',
      );
    }
    const bypass = { origin: input.previewOrigin, secret };
    checks = onOrigin(checks, input.previewOrigin);
    preview = {
      readAs: { from: new URL(input.previewOrigin).origin, to: runner.readAs?.to ?? PROD_ORIGIN },
      fetch: bypassFetch(input.previewOrigin, secret, signedFetch),
      openProbe: runner.openProbe ?? (() => openChromeProbe({ userAgent: AUDIT_USER_AGENT, bypass, signer })),
    };
  }
  const signal = Context.current().cancellationSignal;
  let results: VerifyCheckResult[];
  try {
    results = await withHeartbeat('running finding checks', () =>
      runChecks(checks, {
        openProbe: () => openChromeProbe({ userAgent: AUDIT_USER_AGENT, signer }),
        userAgent: AUDIT_USER_AGENT,
        signal,
        ...runner,
        fetch: signedFetch,
        ...preview,
      }),
    );
  } catch (err) {
    if (err instanceof CheckBroken) throw ApplicationFailure.nonRetryable(err.message, 'VerifyCheckBroken');
    if (err instanceof CheckDisallowed) throw ApplicationFailure.nonRetryable(err.message, 'ChecksDisallowed');
    throw err;
  }
  const passed = results.every((row) => row.pass);
  log.info(
    {
      activity: 'runFindingChecks',
      key: input.key,
      on: input.previewOrigin ?? 'production',
      passed,
      failed: results.filter((row) => !row.pass).map((row) => row.n),
    },
    'finding checks ran',
  );
  return { ranAt: new Date().toISOString(), passed, results };
}
