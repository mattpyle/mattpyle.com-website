import { defaultPayloadConverter } from '@temporalio/common';
import type { History } from '@temporalio/common/proto-utils';
import { isFindingVerdict, parseIssueUrl, parsePrUrl, type FindingVerdict } from './findings.js';

type HistoryEvent = NonNullable<History['events']>[number];
type Payloads = NonNullable<HistoryEvent['workflowExecutionSignaledEventAttributes']>['input'];

export interface RunFacts {
  workflowId: string;
  site: string;
  key: string;
  verdict: FindingVerdict | null;
  verdictAt: string | null;
  issueUrl: string | null;
  prUrl: string | null;
  viaChild: boolean;
  childInFlight: boolean;
  childCostUsd: number | null;
  deploymentId: number | null;
  ranAt: string | null;
  outcome: string;
  closedAt: string | null;
}

export interface RunGitHub {
  issueCreatedAt: string | null;
  prCreatedAt: string | null;
  mergedAt: string | null;
  deployedAt: string | null;
  humanComments: number | null;
  costUsd: number | null;
}

export interface ReportSteps {
  issue: number | null;
  pr: number | null;
  merge: number | null;
  deploy: number | null;
  resolved: number | null;
}

export interface ReportRow {
  key: string;
  workflowId: string;
  approveAt: string;
  steps: ReportSteps;
  total: number | null;
  outcome: string;
  humanComments: number | null;
  costUsd: number | null;
}

function eventTime(event: HistoryEvent): string {
  const ts = event.eventTime;
  const ms = Number(ts?.seconds ?? 0) * 1000 + Math.floor((ts?.nanos ?? 0) / 1e6);
  return new Date(ms).toISOString();
}

function first(payloads: Payloads): unknown {
  const payload = payloads?.payloads?.[0];
  return payload ? defaultPayloadConverter.fromPayload(payload) : undefined;
}

export function readRunHistory(history: History): RunFacts {
  const events = history.events ?? [];
  const started = events[0]?.workflowExecutionStartedEventAttributes;
  const input = first(started?.input) as { site?: string; key?: string; verdict?: unknown } | undefined;
  const site = input?.site ?? '';
  const key = input?.key ?? '';

  const facts: RunFacts = {
    workflowId: `finding/${site}/${key}`,
    site,
    key,
    verdict: null,
    verdictAt: null,
    issueUrl: null,
    prUrl: null,
    viaChild: false,
    childInFlight: false,
    childCostUsd: null,
    deploymentId: null,
    ranAt: null,
    outcome: 'open',
    closedAt: null,
  };

  if (isFindingVerdict(input?.verdict)) {
    facts.verdict = input.verdict;
    facts.verdictAt = eventTime(events[0]);
  }

  const activityType = new Map<string, string>();

  for (const event of events) {
    const id = String(event.eventId);

    const signal = event.workflowExecutionSignaledEventAttributes;
    if (signal?.signalName === 'verdict' && !facts.verdict) {
      const verdict = first(signal.input);
      if (isFindingVerdict(verdict)) {
        facts.verdict = verdict;
        facts.verdictAt = eventTime(event);
      }
      continue;
    }

    const update = event.workflowExecutionUpdateAcceptedEventAttributes?.acceptedRequest?.input;
    if (update?.name === 'record-verdict' && !facts.verdict) {
      const verdict = first(update.args);
      if (isFindingVerdict(verdict)) {
        facts.verdict = verdict;
        facts.verdictAt = eventTime(event);
      }
      continue;
    }

    const scheduled = event.activityTaskScheduledEventAttributes;
    if (scheduled) {
      const name = scheduled.activityType?.name ?? '';
      activityType.set(id, name);
      if (name === 'openFixIssue') {
        facts.issueUrl = null;
        facts.prUrl = null;
        facts.deploymentId = null;
      }
      continue;
    }

    const completed = event.activityTaskCompletedEventAttributes;
    if (completed) {
      const name = activityType.get(String(completed.scheduledEventId));
      const result = first(completed.result) as Record<string, unknown> | undefined;
      if (name === 'openFixIssue' && typeof result?.url === 'string') facts.issueUrl = result.url;
      if (name === 'awaitFixPr' && typeof result?.prUrl === 'string') facts.prUrl = result.prUrl;
      if (name === 'awaitProductionDeploy' && typeof result?.deploymentId === 'number') {
        facts.deploymentId = result.deploymentId;
      }
      continue;
    }

    const childStart = event.startChildWorkflowExecutionInitiatedEventAttributes;
    if (childStart?.workflowType?.name === 'fixFindingWorkflow' || childStart?.workflowType?.name === 'fixAttemptWorkflow') {
      facts.issueUrl = null;
      facts.prUrl = null;
      facts.deploymentId = null;
      facts.viaChild = childStart.workflowType.name === 'fixAttemptWorkflow';
      facts.childInFlight = facts.viaChild;
      facts.childCostUsd = null;
      continue;
    }

    const childEnded =
      event.childWorkflowExecutionFailedEventAttributes ??
      event.childWorkflowExecutionCanceledEventAttributes ??
      event.childWorkflowExecutionTimedOutEventAttributes ??
      event.childWorkflowExecutionTerminatedEventAttributes;
    if (childEnded?.workflowType?.name === 'fixAttemptWorkflow') {
      facts.childInFlight = false;
      continue;
    }

    const child = event.childWorkflowExecutionCompletedEventAttributes;
    if (child) {
      const result = first(child.result) as Record<string, unknown> | undefined;
      if (child.workflowType?.name === 'fixFindingWorkflow' && typeof result?.prUrl === 'string') {
        facts.prUrl = result.prUrl;
      }
      if (child.workflowType?.name === 'fixAttemptWorkflow') {
        facts.childInFlight = false;
        if (typeof result?.prUrl === 'string') facts.prUrl = result.prUrl;
        const cost = (result?.work as { claude?: { costUsd?: unknown } | null } | null | undefined)?.claude?.costUsd;
        facts.childCostUsd = typeof cost === 'number' ? cost : null;
      }
      if (child.workflowType?.name === 'verifyFindingWorkflow' && typeof result?.ranAt === 'string') {
        facts.ranAt = result.ranAt;
      }
      continue;
    }

    const closing =
      event.workflowExecutionCompletedEventAttributes ??
      event.workflowExecutionFailedEventAttributes ??
      event.workflowExecutionTerminatedEventAttributes ??
      event.workflowExecutionCanceledEventAttributes ??
      event.workflowExecutionTimedOutEventAttributes ??
      event.workflowExecutionContinuedAsNewEventAttributes;
    if (closing) facts.closedAt = eventTime(event);
    if (event.workflowExecutionCompletedEventAttributes) {
      const result = first(event.workflowExecutionCompletedEventAttributes.result) as { outcome?: string } | undefined;
      facts.outcome = result?.outcome ?? 'verdict';
    } else if (event.workflowExecutionFailedEventAttributes) {
      facts.outcome = 'failed';
    } else if (event.workflowExecutionTerminatedEventAttributes) {
      facts.outcome = 'terminated';
    } else if (event.workflowExecutionCanceledEventAttributes) {
      facts.outcome = 'canceled';
    } else if (event.workflowExecutionTimedOutEventAttributes) {
      facts.outcome = 'timed-out';
    } else if (event.workflowExecutionContinuedAsNewEventAttributes) {
      facts.outcome = 'continued';
    }
  }

  return facts;
}

export function minutesBetween(from: string | null, to: string | null): number | null {
  if (!from || !to) return null;
  return Math.round((Date.parse(to) - Date.parse(from)) / 6_000) / 10;
}

export interface HandVerify {
  site: string;
  key: string;
  outcome: string;
  ranAt: string | null;
  prUrl: string | null;
  deploymentId: number | null;
}

export function readVerifyHistory(history: History): HandVerify | null {
  const events = history.events ?? [];
  const started = events[0]?.workflowExecutionStartedEventAttributes;
  if (started?.parentWorkflowExecution?.workflowId) return null;
  const input = first(started?.input) as { site?: string; key?: string } | undefined;
  const done = events.find((e) => e.workflowExecutionCompletedEventAttributes)?.workflowExecutionCompletedEventAttributes;
  if (!done) return null;
  const result = first(done.result) as
    | { outcome?: string; ranAt?: string | null; deploy?: { prUrl?: string; deploymentId?: number | null } }
    | undefined;
  if (!result?.outcome) return null;
  return {
    site: input?.site ?? '',
    key: input?.key ?? '',
    outcome: result.outcome,
    ranAt: result.ranAt ?? null,
    prUrl: result.deploy?.prUrl ?? null,
    deploymentId: result.deploy?.deploymentId ?? null,
  };
}

const LEFT_FOR_A_HAND_VERIFY = new Set(['unverifiable', 'merge-timeout', 'deploy-timeout', 'verify-failed', 'canceled']);
const VERIFY_ENDINGS = new Set(['resolved', 'reopened', 'confirmed']);

function leftForAHandVerify(facts: RunFacts): boolean {
  if (facts.verdict?.status !== 'approved' || !facts.closedAt) return false;
  return facts.outcome === 'verdict' || LEFT_FOR_A_HAND_VERIFY.has(facts.outcome);
}

export function applyHandVerifies(runs: RunFacts[], verifies: HandVerify[]): RunFacts[] {
  const picked = new Map<RunFacts, HandVerify>();
  for (const v of verifies) {
    const ranAt = v.ranAt;
    if (!ranAt || !VERIFY_ENDINGS.has(v.outcome)) continue;
    const owner = runs
      .filter((r) => r.site === v.site && r.key === v.key && r.verdict?.status === 'approved' && r.verdictAt && r.verdictAt <= ranAt)
      .sort((a, b) => (a.verdictAt as string).localeCompare(b.verdictAt as string))
      .at(-1);
    if (!owner || !leftForAHandVerify(owner)) continue;
    const cancelled = owner.outcome === 'canceled';
    const closedAt = owner.closedAt as string;
    if (cancelled ? ranAt > closedAt : ranAt < closedAt) continue;
    const held = picked.get(owner)?.ranAt as string | undefined;
    if (!held || (cancelled ? ranAt > held : ranAt < held)) picked.set(owner, v);
  }
  return runs.map((facts) => {
    const hand = picked.get(facts);
    if (!hand) return facts;
    const own = facts.prUrl !== null;
    return {
      ...facts,
      outcome: hand.outcome,
      ranAt: hand.ranAt,
      prUrl: own ? facts.prUrl : hand.prUrl,
      deploymentId: own ? facts.deploymentId : hand.deploymentId,
    };
  });
}

export function buildReportRow(
  history: History,
  github: RunGitHub,
  facts = readRunHistory(history),
  now: Date = new Date(),
): ReportRow | null {
  if (!facts.verdict || !facts.verdictAt) return null;
  const approve = facts.verdictAt;
  const waitingFix =
    facts.outcome === 'open' && facts.verdict.status === 'approved' && !facts.issueUrl && !facts.prUrl && !facts.childInFlight;
  const outcome = waitingFix
    ? `waiting-fix ${Math.max(0, Math.floor((now.getTime() - Date.parse(approve)) / 86_400_000))}d`
    : facts.outcome;
  return {
    key: facts.key,
    workflowId: facts.workflowId,
    approveAt: approve,
    steps: {
      issue: minutesBetween(approve, github.issueCreatedAt),
      pr: minutesBetween(facts.viaChild ? approve : github.issueCreatedAt, github.prCreatedAt),
      merge: minutesBetween(github.prCreatedAt, github.mergedAt),
      deploy: minutesBetween(github.mergedAt, github.deployedAt),
      resolved: minutesBetween(github.deployedAt, facts.ranAt),
    },
    total: minutesBetween(approve, facts.ranAt),
    outcome,
    humanComments: github.humanComments,
    costUsd: facts.viaChild ? facts.childCostUsd : github.costUsd,
  };
}

interface GitHubAuthored {
  user?: { type?: string } | null;
  body?: string | null;
}

export function isHumanAuthor(item: GitHubAuthored): boolean {
  return item.user?.type === 'User';
}

export function countHumanComments(
  issueComments: GitHubAuthored[],
  reviewComments: GitHubAuthored[],
  reviews: GitHubAuthored[],
): number {
  return (
    issueComments.filter(isHumanAuthor).length +
    reviewComments.filter(isHumanAuthor).length +
    reviews.filter((r) => isHumanAuthor(r) && (r.body ?? '').trim() !== '').length
  );
}

export function successAt(statuses: { state?: string; created_at?: string }[]): string | null {
  const times = statuses
    .filter((s) => s.state === 'success' && typeof s.created_at === 'string')
    .map((s) => s.created_at as string)
    .sort();
  return times[0] ?? null;
}

export function costFromJobLog(log: string): number | null {
  const matches = [...log.matchAll(/"total_cost_usd":\s*([0-9]+(?:\.[0-9]+)?(?:e-?[0-9]+)?)/g)];
  const last = matches.at(-1);
  return last ? Number(last[1]) : null;
}

export interface ActionRun {
  id: number;
  event?: string;
  display_title?: string;
  created_at?: string;
}

export function pickIssueRun(runs: ActionRun[], issue: { title: string; createdAt: string }): ActionRun | null {
  const candidates = runs
    .filter((r) => r.event === 'issues' && r.display_title === issue.title && (r.created_at ?? '') >= issue.createdAt)
    .sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? ''));
  return candidates[0] ?? null;
}

export interface GitHubReader {
  json(pathname: string): Promise<any>;
  text(pathname: string): Promise<string | null>;
}

export const ACTION_WORKFLOW = 'claude.yml';

export async function readRunGitHub(
  facts: RunFacts,
  reader: GitHubReader,
): Promise<RunGitHub & { costNote: string | null }> {
  const answers: RunGitHub & { costNote: string | null } = {
    issueCreatedAt: null,
    prCreatedAt: null,
    mergedAt: null,
    deployedAt: null,
    humanComments: null,
    costUsd: null,
    costNote: null,
  };

  const issue = facts.issueUrl ? parseIssueUrl(facts.issueUrl) : null;
  if (issue) {
    const data = await reader.json(`/repos/${issue.repo}/issues/${issue.number}`);
    answers.issueCreatedAt = (data.created_at as string | undefined) ?? null;
    if (answers.issueCreatedAt) {
      try {
        answers.costUsd = await readActionCost(reader, issue.repo, {
          title: String(data.title ?? ''),
          createdAt: answers.issueCreatedAt,
        });
        if (answers.costUsd === null) answers.costNote = `no cost line for ${facts.issueUrl}`;
      } catch (err) {
        answers.costNote = `${facts.issueUrl}: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  }

  const pr = facts.prUrl ? parsePrUrl(facts.prUrl) : null;
  if (pr) {
    const data = await reader.json(`/repos/${pr.repo}/pulls/${pr.number}`);
    answers.prCreatedAt = (data.created_at as string | undefined) ?? null;
    answers.mergedAt = (data.merged_at as string | null | undefined) ?? null;
    const [issueComments, reviewComments, reviews] = await Promise.all([
      reader.json(`/repos/${pr.repo}/issues/${pr.number}/comments?per_page=100`),
      reader.json(`/repos/${pr.repo}/pulls/${pr.number}/comments?per_page=100`),
      reader.json(`/repos/${pr.repo}/pulls/${pr.number}/reviews?per_page=100`),
    ]);
    answers.humanComments = countHumanComments(issueComments, reviewComments, reviews);

    if (facts.deploymentId !== null) {
      const statuses = await reader.json(`/repos/${pr.repo}/deployments/${facts.deploymentId}/statuses?per_page=100`);
      answers.deployedAt = successAt(statuses);
    }
  }

  return answers;
}

async function readActionCost(
  reader: GitHubReader,
  repo: string,
  issue: { title: string; createdAt: string },
): Promise<number | null> {
  const since = encodeURIComponent(`>=${issue.createdAt}`);
  const listed = await reader.json(
    `/repos/${repo}/actions/workflows/${ACTION_WORKFLOW}/runs?event=issues&created=${since}&per_page=100`,
  );
  const run = pickIssueRun((listed.workflow_runs ?? []) as ActionRun[], issue);
  if (!run) return null;
  const jobs = await reader.json(`/repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`);
  let total: number | null = null;
  for (const job of (jobs.jobs ?? []) as { id: number }[]) {
    const log = await reader.text(`/repos/${repo}/actions/jobs/${job.id}/logs`);
    const cost = log ? costFromJobLog(log) : null;
    if (cost !== null) total = (total ?? 0) + cost;
  }
  return total;
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export interface ReportFooter {
  rows: number;
  medianTotal: number | null;
  totalRows: number;
  medianHumanActions: number | null;
  mergedRows: number;
}

export function reportFooter(rows: ReportRow[]): ReportFooter {
  const totals = rows.map((r) => r.total).filter((t): t is number => t !== null);
  const actions = rows
    .filter((r) => r.steps.merge !== null && r.humanComments !== null)
    .map((r) => (r.humanComments as number) + 2);
  return {
    rows: rows.length,
    medianTotal: median(totals),
    totalRows: totals.length,
    medianHumanActions: median(actions),
    mergedRows: actions.length,
  };
}

const HEADERS = ['Key', 'Approve', 'Issue', 'PR', 'Merge', 'Deploy', 'Resolved', 'Total', 'Outcome', 'Comments', 'Cost'];
const DASH = '-';

function formatLocal(iso: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(iso));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const hour = get('hour') === '24' ? '00' : get('hour');
  return `${get('year')}-${get('month')}-${get('day')} ${hour}:${get('minute')}`;
}

const num = (n: number | null): string => (n === null ? DASH : n.toFixed(1));

function cells(row: ReportRow, timeZone: string): string[] {
  return [
    row.key,
    formatLocal(row.approveAt, timeZone),
    num(row.steps.issue),
    num(row.steps.pr),
    num(row.steps.merge),
    num(row.steps.deploy),
    num(row.steps.resolved),
    num(row.total),
    row.outcome,
    row.humanComments === null ? DASH : String(row.humanComments),
    row.costUsd === null ? DASH : row.costUsd.toFixed(2),
  ];
}

function footerLine(footer: ReportFooter): string {
  const total = footer.medianTotal === null ? DASH : `${footer.medianTotal.toFixed(1)} min`;
  const actions = footer.medianHumanActions === null ? DASH : String(footer.medianHumanActions);
  return (
    `${footer.rows} row${footer.rows === 1 ? '' : 's'}. ` +
    `Median total ${total} (${footer.totalRows} verified). ` +
    `Median human actions ${actions} (${footer.mergedRows} merged; comments plus the approve and the merge).`
  );
}

const LEGEND =
  'Minutes from the previous step: approve to issue, issue to PR, PR to merge, merge to deploy, deploy to resolved. Total is approve to resolved. A fix child has no issue: its PR is approve to PR. Approve is local time; cost is USD.';

export function renderFindingReport(rows: ReportRow[], opts: { markdown: boolean; timeZone: string }): string {
  const body = rows.map((r) => cells(r, opts.timeZone));
  const footer = footerLine(reportFooter(rows));
  if (opts.markdown) {
    const line = (values: string[]) => `| ${values.join(' | ')} |`;
    return [
      line(HEADERS),
      line(HEADERS.map((_, i) => (i < 2 || i === 8 ? '---' : '--:'))),
      ...body.map(line),
      '',
      LEGEND,
      '',
      footer,
    ].join('\n');
  }
  const widths = HEADERS.map((h, i) => Math.max(h.length, ...body.map((c) => c[i].length)));
  const pad = (values: string[]) =>
    values
      .map((v, i) => (i < 2 || i === 8 ? v.padEnd(widths[i]) : v.padStart(widths[i])))
      .join('  ')
      .trimEnd();
  return [pad(HEADERS), ...body.map(pad), '', LEGEND, footer].join('\n');
}
