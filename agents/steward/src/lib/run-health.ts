import type { ActionUsageSample } from './action-usage.js';
import { lighthouseVersionCounts } from './scorecard-aggregate.js';
import { renderedNothing } from './agent-audit/report-shape.js';
import { summariseRecheck, type RecheckFindingsResult, type RecheckOutcome, type RecheckRow } from './findings-recheck.js';

export type FixedHealthSignal =
  | 'nightly-scorecard'
  | 'action-usage'
  | 'run-shape';

const RECHECK_FAMILY = 'findings-recheck';

export type FindingsRecheckSignal = `${typeof RECHECK_FAMILY}:${string}`;

export type HealthSignal = FixedHealthSignal | FindingsRecheckSignal;

export function findingsRecheckSignal(site: string): FindingsRecheckSignal {
  return `${RECHECK_FAMILY}:${site}`;
}

export const HEALTH_CHECK_SLUGS: Record<FixedHealthSignal | typeof RECHECK_FAMILY, string> = {
  'nightly-scorecard': 'steward-nightly-scorecard',
  'action-usage': 'steward-action-usage',
  'run-shape': 'steward-run-shape',
  [RECHECK_FAMILY]: 'steward-findings-recheck',
};

export function healthCheckSlug(signal: HealthSignal): string {
  const prefix = `${RECHECK_FAMILY}:`;
  if (signal.startsWith(prefix)) return `${HEALTH_CHECK_SLUGS[RECHECK_FAMILY]}-${signal.slice(prefix.length)}`;
  return HEALTH_CHECK_SLUGS[signal as FixedHealthSignal];
}

export function healthPingUrl(base: string, signal: HealthSignal, ok: boolean): string {
  const trimmed = base.replace(/\/+$/, '');
  const slug = healthCheckSlug(signal);
  return ok ? `${trimmed}/${slug}` : `${trimmed}/${slug}/fail`;
}

export interface RunShape {
  ok: boolean;
  summary: string;
}

export interface ScorecardShapeInput {
  pages: Array<{ url: string; ok: boolean; error?: string; lighthouseVersion?: string }>;
  decision: string;
  iso: string;
  merge?: ScorecardMergeShape;
  held?: { prUrl: string };
}

export type ScorecardMergeShape =
  | { merged: true; mergeSha: string; prUrl: string }
  | { merged: false; condition: string; detail: string; prUrl: string };

export function scorecardRunShape(input: ScorecardShapeInput): RunShape {
  const base = scorecardPagesAndVersionsShape(input);
  if (input.held) {
    return {
      ok: false,
      summary:
        `Scorecard ${input.iso} is held. ${base.summary} Steward opened the run's PR and did not merge it: ` +
        `${input.held.prUrl}. Check the numbers, then merge it by hand or close it. ` +
        'The next healthy night publishes its own PR.',
    };
  }
  const merge = input.merge;
  if (!merge) return base;
  if (merge.merged) {
    return { ok: base.ok, summary: `${base.summary} Run-log PR ${merge.prUrl} merged as ${merge.mergeSha}.` };
  }
  return {
    ok: false,
    summary:
      `Scorecard ${input.iso} completed but Steward did not merge its run-log PR (${merge.condition}): ` +
      `${merge.detail}. PR: ${merge.prUrl}. The run and its archive are good; the PR stays open, so ` +
      'check it and merge it by hand.' +
      (base.ok ? '' : ` ${base.summary}`),
  };
}

function scorecardPagesAndVersionsShape(input: ScorecardShapeInput): RunShape {
  const versions = lighthouseVersionCounts(input.pages);
  if (versions.length > 1) {
    const named = versions.map((v) => `Lighthouse ${v.version} on ${v.pages} page(s)`).join(', ');
    const base = pagesShape(input);
    return {
      ok: false,
      summary:
        `Scorecard ${input.iso} completed but its pages were measured by different Lighthouse versions: ${named}. ` +
        'The two workers on steward-audit disagree about the install; run `npm ci` on the one that is stale ' +
        '(the local worker refuses to start on a mismatch, so a worker started before that guard is the likely one). ' +
        'No run-log PR opened; the per-run record is archived.' +
        (base.ok ? '' : ` ${base.summary}`),
    };
  }
  return pagesShape(input);
}

function pagesShape(input: ScorecardShapeInput): RunShape {
  const failed = input.pages.filter((p) => !p.ok);
  if (failed.length === 0) {
    return {
      ok: true,
      summary:
        `Scorecard ${input.iso}: ${input.pages.length} page(s) audited, none failed, ` +
        `decision ${input.decision}.`,
    };
  }
  const named = failed.slice(0, 5).map((p) => `${p.url}${p.error ? ` (${p.error})` : ''}`);
  const rest = failed.length > named.length ? `, and ${failed.length - named.length} more` : '';
  if (failed.length === input.pages.length) {
    return {
      ok: false,
      summary:
        `Scorecard ${input.iso} completed but 0 of ${input.pages.length} page(s) could be ` +
        `audited: ${named.join('; ')}${rest}. The auditor read no page, so the run measured ` +
        'the worker, not the site. No run-log PR opened; the per-run record is archived with ' +
        'each page\'s error. Check the hosted worker\'s logs.',
    };
  }
  return {
    ok: false,
    summary:
      `Scorecard ${input.iso} completed but ${failed.length} of ${input.pages.length} page(s) ` +
      `could not be audited: ${named.join('; ')}${rest}. The run finished, so nothing else will ` +
      'report this. Check the hosted worker\'s logs before trusting the numbers, and expect the ' +
      'run-log PR (if one opened) to record a measurement of the auditor rather than of the site.',
  };
}

export function recheckShape(result: RecheckFindingsResult): RunShape {
  const base = summariseRecheck(result);
  const unwatched = result.rows.filter((row) => row.outcome in WATCH_ACTIONS);
  if (unwatched.length > 0) return unwatchedShape(base, result.rows.length, unwatched);
  const bad = result.rows.filter((row) => row.outcome === 'write failed' || row.outcome === 'could not measure');
  if (bad.length === 0) return { ok: true, summary: base };
  const named = bad.slice(0, 5).map((row) => `${row.keyShort ?? row.key} ${row.outcome}${row.detail ? ` (${row.detail})` : ''}`);
  const rest = bad.length > named.length ? `, and ${bad.length - named.length} more` : '';
  return {
    ok: false,
    summary:
      `${base} ${bad.length} of ${result.rows.length} finding(s) were not rechecked cleanly: ` +
      `${named.join('; ')}${rest}. The run finished, so nothing else will report this. ` +
      "Each of these left the finding's file as it was, so its live_on may be stale. " +
      "Check the hosted worker's logs for the GitHub write or the browser check that failed.",
  };
}

const WATCH_ACTIONS: Partial<Record<RecheckOutcome, string>> = {
  'watch stale': 'For a stale watch, run `steward finding measure-now <key>`, and check the hosted worker if it stays stale.',
  'watch broken': 'For a broken watch, mend what the failure in brackets names; the next attempt reads it again.',
  'not watching': 'For a run that is not watching, `steward finding status <key>` says where it is.',
  'no run': 'Argus starts a missing run.',
};

function unwatchedShape(base: string, total: number, rows: RecheckRow[]): RunShape {
  const named = rows.slice(0, 5).map((row) => `${row.key} ${row.outcome}${row.detail ? ` (${row.detail})` : ''}`);
  const rest = rows.length > named.length ? `, and ${rows.length - named.length} more` : '';
  const todo = Object.entries(WATCH_ACTIONS)
    .filter(([outcome]) => rows.some((row) => row.outcome === outcome))
    .map(([, action]) => action);
  return {
    ok: false,
    summary:
      `${base} ${rows.length} of ${total} finding(s) are not watched as they should be: ` +
      `${named.join('; ')}${rest}. The run finished, so nothing else will report this. ${todo.join(' ')}`,
  };
}

export interface DeepAuditShapeInput {
  origin: string;
  sampled: number;
  rendered: number;
}

export function deepAuditShape(input: DeepAuditShapeInput): RunShape {
  if (!renderedNothing(input.sampled, input.rendered)) {
    return {
      ok: true,
      summary: `Deep audit of ${input.origin}: ${input.rendered}/${input.sampled} page(s) rendered.`,
    };
  }
  return {
    ok: false,
    summary:
      `Deep audit of ${input.origin} completed with 0 of ${input.sampled} sampled page(s) ` +
      'rendered, so its rendered-experience numbers are empty while the report reads as ' +
      'finished. The browser half of the audit produced nothing. Check the worker\'s logs for a ' +
      'Chrome that would not start, a cleanup step that hung, or leaked child processes.',
  };
}

export const ACTION_RATE_ALERT_PER_SECOND = 5;

function formatRate(perSecond: number): string {
  return `${perSecond.toFixed(2)}/s`;
}

function describeRow(row: { workflowType: string; actionType: string; rate: number }): string {
  return `${row.workflowType} (${row.actionType}) at ${formatRate(row.rate)}`;
}

export function actionUsageShape(
  sample: ActionUsageSample,
  thresholdPerSecond = ACTION_RATE_ALERT_PER_SECOND,
): RunShape {
  const rate = formatRate(sample.foregroundPerSecond);
  const top = sample.billable[0];

  if (sample.foregroundPerSecond <= thresholdPerSecond) {
    if (sample.idle) {
      return {
        ok: true,
        summary:
          `Temporal Cloud action usage in ${sample.namespace}: the sampled minute was idle — the ` +
          'endpoint reported no action series at all, which is the namespace at rest and not a ' +
          `measurement of zero. Alert threshold ${formatRate(thresholdPerSecond)} foreground.`,
      };
    }
    return {
      ok: true,
      summary:
        `Temporal Cloud action usage in ${sample.namespace}: ${rate} foreground, against an alert ` +
        `threshold of ${formatRate(thresholdPerSecond)}` +
        (top ? `; the busiest billable series was ${describeRow(top)}.` : ', and no billable series.'),
    };
  }

  const named = sample.billable.slice(0, 3).map((row) => `- ${describeRow(row)}`);
  const rows = named.length
    ? `The busiest billable series in that minute:\n${named.join('\n')}\n`
    : 'No billable series were reported for the namespace, which is odd beside a foreground rate ' +
      'this high and is itself worth a look.\n';

  return {
    ok: false,
    summary:
      `Temporal Cloud action usage in ${sample.namespace} is ${rate} foreground, above the ` +
      `${formatRate(thresholdPerSecond)} alert threshold, sustained across the sampled minute. ` +
      'A rate this high held for any length of time is a workflow looping rather than work ' +
      `getting done: the nightly scorecard's own busiest minute stays well under the threshold.\n` +
      rows +
      'Actions bill past the trial credits rather than stopping, so this is a spend alert. ' +
      'Check the namespace\'s running workflows for the type named above and terminate the loop, ' +
      'then read the day against https://cloud.temporal.io/usage — the usage page is the record ' +
      'of what was actually spent, which one minute\'s rate cannot tell you.',
  };
}

export function actionUsageUnavailableShape(namespace: string, reason: string): RunShape {
  return {
    ok: false,
    summary:
      `Temporal Cloud action usage in ${namespace} could not be sampled: ${reason}. Nothing else ` +
      'in the run is affected — the scorecard measures the site and publishes exactly as it ' +
      'always does — but until this clears, nothing is watching the action rate, which is the ' +
      'one spend surface on this account that bills past its credits. A 401 or 403 means the ' +
      'metrics API key expired or lost its role; anything else is the endpoint itself. ' +
      'Re-issuing the key is in steward/docs/rotate-a-credential.md, in the private operator docs.',
  };
}
