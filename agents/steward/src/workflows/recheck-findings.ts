import * as wf from '@temporalio/workflow';
import type { checksActivities, findingsActivities } from '../hosted-registry.js';
import { findingWorkflowId, listedRuns, type Verification } from '../lib/findings.js';
import { findingsRecheckSignal, recheckShape } from '../lib/run-health.js';
import {
  FINDING_OWNED,
  judgeWatch,
  summariseRecheck,
  vancouverDay,
  type RecheckFindingsInput,
  type RecheckFindingsResult,
  type RecheckRow,
  type WatchRun,
} from '../lib/findings-recheck.js';
import { QUEUE_FINDINGS, QUEUE_FINDINGS_CHECKS } from '../lib/task-queues.js';

export type { RecheckFindingsInput, RecheckFindingsResult } from '../lib/findings-recheck.js';

// determinism: RECHECK_OWNER_BY_ID_PATCH replaces the open-run list with lookups by ID.
// determinism: recheck-findings-pre-heartbeat.bin and recheck-findings-watch-pre.bin lack it.
// determinism: recheck-findings-owner-by-id.bin holds the path with the marker.
export const RECHECK_OWNER_BY_ID_PATCH = 'recheck-owner-by-id';

const WATCH_SECOND_READ_DELAY = '30 seconds';

const DURABLE = {
  scheduleToCloseTimeout: '6 hours',
  retry: { initialInterval: '2 seconds', backoffCoefficient: 2, maximumInterval: '15 minutes' },
} as const;

const reading = wf.proxyActivities<
  Pick<typeof findingsActivities, 'readSiteHosts' | 'readFindingsIndex' | 'listOpenFindingWorkflows' | 'readRecheckBlock' | 'readWatchRun'>
>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  scheduleToCloseTimeout: DURABLE.scheduleToCloseTimeout,
  retry: { ...DURABLE.retry, nonRetryableErrorTypes: ['AuthError', 'NotFound', 'StoreLayout', 'SiteConfigInvalid', 'FindingMissing'] },
});

const checking = wf.proxyActivities<Pick<typeof checksActivities, 'runFindingChecks'>>({
  taskQueue: QUEUE_FINDINGS_CHECKS,
  startToCloseTimeout: '15 minutes',
  heartbeatTimeout: '30 seconds',
  retry: { maximumAttempts: 2, initialInterval: '30 seconds', nonRetryableErrorTypes: ['VerifyCheckBroken'] },
});

const writing = wf.proxyActivities<Pick<typeof findingsActivities, 'writeFindingRecheck'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  scheduleToCloseTimeout: DURABLE.scheduleToCloseTimeout,
  retry: { ...DURABLE.retry, nonRetryableErrorTypes: ['AuthError', 'FindingMoved', 'FindingMissing', 'FindingMalformed', 'BadInput', FINDING_OWNED] },
});

const alerting = wf.proxyActivities<Pick<typeof findingsActivities, 'reportRunHealth'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: { maximumAttempts: 1 },
});

function describeError(err: unknown): string {
  let current: unknown = err;
  let best = '';
  for (let depth = 0; current instanceof Error && depth < 5; depth++) {
    if (current.message && current.message !== 'Activity task failed') best = current.message;
    current = (current as Error).cause;
  }
  return best || (err instanceof Error ? err.message : String(err));
}

function isFindingOwned(err: unknown): boolean {
  return err instanceof wf.ActivityFailure && err.cause instanceof wf.ApplicationFailure && err.cause.type === FINDING_OWNED;
}

export async function recheckFindingsWorkflow(input: RecheckFindingsInput): Promise<RecheckFindingsResult> {
  let result: RecheckFindingsResult;
  try {
    result = await recheck(input);
  } catch (err) {
    await alerting.reportRunHealth({
      signal: findingsRecheckSignal(input.site),
      shape: {
        ok: false,
        summary:
          `Findings recheck of ${input.site} against ${input.repo} failed: ${describeError(err)}. ` +
          'Findings after the failure point were not rechecked, and the next daily run starts again. ' +
          'The workflow history in Temporal Cloud names the failing step.',
      },
    });
    throw err;
  }

  wf.log.info(summariseRecheck(result));
  await alerting.reportRunHealth({ signal: findingsRecheckSignal(input.site), shape: recheckShape(result) });
  return result;
}

async function recheck(input: RecheckFindingsInput): Promise<RecheckFindingsResult> {
  const at = new Date(Date.now()).toISOString();
  const { workflowId } = wf.workflowInfo();
  const { origin, hosts, watch } = await reading.readSiteHosts({ repo: input.repo, site: input.site });
  const index = await reading.readFindingsIndex(input.repo, input.site);
  const approved = index.filter((entry) => entry.status === 'approved').map((entry) => entry.key);
  if (watch === true) return { site: input.site, at, rows: await readWatches(input, approved, { origin, hosts }) };
  const byId = wf.patched(RECHECK_OWNER_BY_ID_PATCH);
  const open = byId
    ? new Set<string>()
    : new Set(listedRuns(await reading.listOpenFindingWorkflows({ idsOnly: true })).map((run) => (typeof run === 'string' ? run : run.workflowId)));

  const rows: RecheckRow[] = [];
  for (const key of approved) {
    if (open.has(findingWorkflowId(input.site, key))) {
      rows.push({ key, outcome: 'has an open run', detail: `${findingWorkflowId(input.site, key)} owns the file` });
      continue;
    }
    const block = await reading.readRecheckBlock({ repo: input.repo, site: input.site, key, origin, hosts, ...(byId ? { skipOwnedFinding: true } : {}) });
    if (block.state === 'owned') {
      rows.push({ key, outcome: 'has an open run', detail: `${block.workflowId} owns the file` });
      continue;
    }
    const short = block.keyShort ? { keyShort: block.keyShort } : {};
    if (block.state === 'skip') {
      rows.push({ key, ...short, outcome: 'skipped', detail: block.reason });
      continue;
    }
    if (block.state === 'none') {
      rows.push({ key, ...short, outcome: 'no checks' });
      continue;
    }
    if (block.state === 'refused') {
      rows.push({ key, ...short, outcome: 'could not measure', detail: `the block was refused: ${block.problems.join('; ')}` });
      continue;
    }

    let run;
    try {
      run = await checking.runFindingChecks({ key, checks: block.checks });
    } catch (err) {
      rows.push({ key, ...short, outcome: 'could not measure', detail: describeError(err) });
      continue;
    }

    try {
      if (run.passed) {
        const verification: Verification = {
          status: 'resolved',
          at: run.ranAt,
          workflowId,
          source: 'finding',
          rows: run.results,
        };
        const written = await writing.writeFindingRecheck({ repo: input.repo, site: input.site, key, verification });
        rows.push({ key, ...short, outcome: 'resolved', detail: `${run.results.length} of ${run.results.length} checks pass`, commitSha: written.commitSha });
      } else {
        const day = vancouverDay(run.ranAt);
        const written = await writing.writeFindingRecheck({ repo: input.repo, site: input.site, key, liveOn: day });
        const failed = run.results.filter((row) => !row.pass).map((row) => `check ${row.n}: ${row.measured}`);
        rows.push({ key, ...short, outcome: 'still present', detail: `live_on ${day}; ${failed.join('; ')}`, commitSha: written.commitSha });
      }
    } catch (err) {
      rows.push(
        isFindingOwned(err)
          ? { key, ...short, outcome: 'has an open run', detail: `${findingWorkflowId(input.site, key)} owns the file` }
          : { key, ...short, outcome: 'write failed', detail: describeError(err) },
      );
    }
  }

  return { site: input.site, at, rows };
}

async function readWatches(
  input: RecheckFindingsInput,
  keys: string[],
  site: { origin: string; hosts: string[] },
): Promise<RecheckRow[]> {
  const read = (key: string) => reading.readWatchRun({ workflowId: findingWorkflowId(input.site, key) });
  const runs = new Map<string, WatchRun>();
  for (const key of keys) runs.set(key, await read(key));

  const unsure = keys.filter((key) => {
    const run = runs.get(key)!;
    return run.state === 'open' && !run.pending;
  });
  if (unsure.length > 0) {
    await wf.sleep(WATCH_SECOND_READ_DELAY);
    for (const key of unsure) runs.set(key, await read(key));
  }

  const rows: RecheckRow[] = [];
  for (const key of keys) {
    const run = runs.get(key)!;
    if (run.state === 'open') {
      rows.push(
        run.pending
          ? { key, ...judgeWatch(run.pending, Date.now()) }
          : {
              key,
              outcome: 'not watching',
              detail:
                run.step === 'recording-look'
                  ? "the run is open at recording-look: Argus's look is being written, and writeFindingLook is pending or retrying"
                  : `the run is open at ${run.step ?? 'an unknown step'} with no pending watchFinding`,
            },
      );
      continue;
    }
    const block = await reading.readRecheckBlock({ repo: input.repo, site: input.site, key, ...site });
    const short = block.keyShort ? { keyShort: block.keyShort } : {};
    rows.push(
      block.state === 'skip'
        ? { key, ...short, outcome: 'skipped', detail: block.reason }
        : { key, ...short, outcome: 'no run', detail: `no open ${findingWorkflowId(input.site, key)}` },
    );
  }
  return rows;
}
