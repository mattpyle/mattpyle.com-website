import { createRequire } from 'node:module';
import { ApplicationFailure, Context } from '@temporalio/activity';
import {
  GITHUB_REPO,
  SCORECARD_ARCHIVE_BRANCH,
  SCORECARD_ARCHIVE_REL,
  SCORECARD_RUNS_PATH,
} from '../config.js';
import { gh, ghResponse } from '../lib/github.js';
import {
  checkChangedFiles,
  checkPullIdentity,
  checksRefusal,
  evaluateScorecardChecks,
  pullNumberFromUrl,
  type CheckRunLike,
  type ScorecardChecksResult,
  type ScorecardMergeOutcome,
} from '../lib/scorecard-merge.js';
import {
  branchSha,
  commitFiles,
  defaultBranch,
  ensureBranch,
  fastForwardBranch,
  openOrUpdatePr,
  readRepoFile,
  resetBranch,
} from '../lib/github-contents.js';
import { AUDIT_USER_AGENT } from '../lib/agent-audit/safe-fetch.js';
import { signerFromEnv } from '../lib/agent-audit/request-signing.js';
import { stewardFetch } from '../lib/agent-audit/signed-fetch.js';
import { measureReadingBudget, type ReadingBudget } from '../lib/agent-audit/reading-budget.js';
import { auditUrl } from '../lib/audit-engine.js';
import { AxeFramesError, axeCacheForRun, runAxeInChrome } from '../lib/axe-chrome.js';
import type { AuditRunners } from '../lib/audit-engine.js';
import { log } from '../lib/logger.js';
import { agenticCheckLabel, parsePageCount, planLighthouse, validateCommentary } from '../lib/scorecard-aggregate.js';
import type { AuditPlan, PageAuditOutcome, PageCheckResult, PublishableRun, ScorecardMetric, ScorecardRunRecord } from '../lib/scorecard-aggregate.js';


function extractLocs(xml: string): string[] {
  return [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].trim());
}

function extractUrls(xml: string): Array<{ loc: string; lastmod?: string }> {
  return [...xml.matchAll(/<url>([\s\S]*?)<\/url>/g)].map((m) => ({
    loc: /<loc>([^<]+)<\/loc>/.exec(m[1])?.[1].trim() ?? '',
    lastmod: /<lastmod>([^<]+)<\/lastmod>/.exec(m[1])?.[1].trim(),
  }));
}

function sitemapFailure(message: string, status: number): Error {
  return status === 404 ? ApplicationFailure.nonRetryable(message, 'SitemapNotFound') : new Error(message);
}

export async function resolveAuditUrls(sitemapUrl: string): Promise<AuditPlan> {
  const get = stewardFetch();
  const idxRes = await get(sitemapUrl);
  if (!idxRes.ok) {
    throw sitemapFailure(`sitemap index fetch failed: ${sitemapUrl} -> ${idxRes.status}`, idxRes.status);
  }
  const idx = await idxRes.text();
  const subSitemaps = extractLocs(idx);
  if (subSitemaps.length === 0) {
    throw ApplicationFailure.nonRetryable(`sitemap index ${sitemapUrl} referenced no sitemaps`, 'SitemapEmpty');
  }

  const entries = new Map<string, { loc: string; lastmod?: string }>();
  for (const loc of subSitemaps) {
    const res = await get(loc);
    if (!res.ok) throw sitemapFailure(`sitemap fetch failed: ${loc} -> ${res.status}`, res.status);
    for (const entry of extractUrls(await res.text())) if (entry.loc) entries.set(entry.loc, entry);
  }

  const published = await readPublishedScorecard();
  const archive = published?.id
    ? await readRepoFile(`${SCORECARD_ARCHIVE_REL}/${published.id}.json`, await defaultBranch())
    : undefined;
  const prior = archive ? (JSON.parse(archive.text) as ScorecardArchiveRecord) : undefined;
  const plan = planLighthouse([...entries.values()], prior && { iso: prior.iso, rows: prior.perPage });
  log.info(
    { activity: 'resolveAuditUrls', sitemapUrl, count: plan.urls.length, skipped: plan.skip.length, urls: plan.urls },
    'resolved live audit URL set',
  );
  return plan;
}

export interface RunStamp {
  iso: string;
  timestamp: string;
}

export async function resolveRunStamp(timeZone: string): Promise<RunStamp> {
  const now = new Date();
  let dtf: Intl.DateTimeFormat;
  try {
    dtf = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch (err) {
    throw ApplicationFailure.nonRetryable(
      `"${timeZone}" is not a time zone: ${err instanceof Error ? err.message : String(err)}`,
      'BadTimeZone',
    );
  }
  const map: Record<string, string> = {};
  for (const part of dtf.formatToParts(now)) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }

  const asUTC = Date.UTC(
    Number(map.year),
    Number(map.month) - 1,
    Number(map.day),
    Number(map.hour),
    Number(map.minute),
    Number(map.second),
  );
  const offsetMinutes = Math.round((asUTC - now.getTime()) / 60_000);
  const sign = offsetMinutes < 0 ? '-' : '+';
  const abs = Math.abs(offsetMinutes);
  const offsetH = String(Math.floor(abs / 60)).padStart(2, '0');
  const offsetM = String(abs % 60).padStart(2, '0');

  return {
    iso: `${map.year}-${map.month}-${map.day}`,
    timestamp: `${map.year}-${map.month}-${map.day}T${map.hour}:${map.minute}:${map.second}${sign}${offsetH}:${offsetM}`,
  };
}

export async function auditLiveUrl(
  url: string,
  opts: { runners?: Partial<AuditRunners>; fetch?: typeof fetch; skipLighthouse?: boolean } = {},
): Promise<PageAuditOutcome> {
  const ctx = Context.current();
  const signal = ctx.cancellationSignal;
  const pump = setInterval(() => ctx.heartbeat(`auditing ${url}`), 5_000);
  try {
    ctx.heartbeat(`auditing ${url}`);
    const signer = signerFromEnv();
    const cacheDir = opts.runners?.axe ? undefined : await axeCacheForRun(ctx.info.workflowExecution?.runId ?? 'no-run');
    const runners: Partial<AuditRunners> = {
      ...(cacheDir ? { axe: (axeUrl, axeSignal, axeOpts) => runAxeInChrome(axeUrl, axeSignal, { ...axeOpts, signer, cacheDir }) } : {}),
      ...opts.runners,
    };
    const raw = await auditUrl(url, signal, { userAgent: AUDIT_USER_AGENT, signer, runners, skipLighthouse: opts.skipLighthouse }).catch((err: unknown) => {
      if (err instanceof AxeFramesError) throw ApplicationFailure.nonRetryable(err.message, 'AxeFramesError');
      throw err;
    });
    const readingBudget = await measureLiveReadingBudget(url, signal, stewardFetch(opts.fetch ?? fetch, signer));
    return {
      url,
      ok: true,
      scores: raw.scores,
      agenticChecks: raw.agenticChecks,
      axeViolations: raw.axeViolations.length,
      axeVersion: AXE_VERSION,
      ...(opts.skipLighthouse ? { lighthouseSkipped: true as const } : {}),
      ...(raw.lhr.lighthouseVersion ? { lighthouseVersion: raw.lhr.lighthouseVersion } : {}),
      ...(readingBudget ? { readingBudget } : {}),
    };
  } finally {
    clearInterval(pump);
  }
}

async function measureLiveReadingBudget(
  url: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
): Promise<ReadingBudget | undefined> {
  const get = async (accept: string) => {
    const res = await fetchImpl(url, {
      signal,
      headers: { accept },
    });
    return { ok: res.ok, type: (res.headers.get('content-type') ?? '').toLowerCase(), body: await res.text() };
  };
  try {
    const html = await get('text/html');
    if (!html.ok) {
      log.warn({ activity: 'auditLiveUrl', url, status: 'not ok' }, 'reading budget not measured: the page did not answer 200');
      return undefined;
    }
    const md = await get('text/markdown');
    const twin = md.ok && !md.type.includes('text/html') && !/^\s*(<!doctype html|<html[\s>])/i.test(md.body);
    return measureReadingBudget({ html: html.body, markdown: twin ? md.body : null }).budget;
  } catch (err) {
    log.warn({ activity: 'auditLiveUrl', url, err }, 'reading budget not measured: a fetch failed');
    return undefined;
  }
}

const AXE_VERSION = (createRequire(import.meta.url)('axe-core/package.json') as { version: string }).version;

export interface PublishedScorecard extends PublishableRun {
  id?: string;
  pageCount?: number;
}

function parseRunLog(text: string, base: string): ScorecardRunRecord[] {
  try {
    return JSON.parse(text) as ScorecardRunRecord[];
  } catch (err) {
    throw ApplicationFailure.nonRetryable(
      `${SCORECARD_RUNS_PATH} on ${base} does not parse: ${err instanceof Error ? err.message : String(err)}`,
      'ScorecardRunsMalformed',
    );
  }
}

export async function readPublishedScorecard(): Promise<PublishedScorecard | undefined> {
  const base = await defaultBranch();
  const file = await readRepoFile(SCORECARD_RUNS_PATH, base);
  if (!file) return undefined;
  const runs = parseRunLog(file.text, base);
  if (runs.length === 0) return undefined;
  return {
    id: runs[0].id,
    iso: runs[0].iso,
    metrics: runs[0].metrics,
    scope: runs[0].scope,
    tools: runs[0].tools,
    pageCount: parsePageCount(runs[0].scope),
  };
}

export interface PerPageDetail {
  url: string;
  scores: Record<string, number>;
  axeViolations: number;
  readingBudget?: ReadingBudget;
  performanceSamples?: number[];
  agenticChecks?: PageCheckResult[];
  lighthouseSkipped?: true;
  lighthouseLastmod?: string;
}

function agenticCell(checks: PageCheckResult[] | undefined): string {
  if (!checks) return 'not recorded';
  if (checks.length === 0) return 'none ran';
  const passed = checks.filter((c) => c.passed).length;
  const failing = checks
    .filter((c) => !c.passed)
    .map((c) => `${agenticCheckLabel(c.id)} ${c.score === null ? 'no score' : c.score}`);
  return failing.length === 0 ? `${passed}/${checks.length}` : `${passed}/${checks.length} (not passing: ${failing.join(', ')})`;
}

function readingBudgetCell(budget: ReadingBudget | undefined): string {
  if (!budget) return 'not measured';
  return `${budget.text.share}% / ${budget.markdown ? `${budget.markdown.share}%` : 'no twin'}`;
}

export interface PublishScorecardRunInput {
  record: Omit<ScorecardRunRecord, 'id'>;
  perPage: PerPageDetail[];
  dryRun?: boolean;
  archive?: { decision: 'open-pr' | 'no-op'; reason: string };
  held?: { failedPages: number; totalPages: number };
}

export interface PublishScorecardRunResult {
  branch: string;
  prUrl: string;
  id: string;
  prNumber?: number;
  headSha?: string;
  committed?: boolean;
  archivePath?: string;
  archiveId?: string;
}

function uniqueId(iso: string, existing: ScorecardRunRecord[]): string {
  const ids = new Set(existing.map((r) => r.id));
  if (!ids.has(iso)) return iso;
  for (let n = 2; ; n++) {
    const candidate = `${iso}-${n}`;
    if (!ids.has(candidate)) return candidate;
  }
}

interface ScorecardPrBodyOptions {
  dryRun: boolean;
  held?: { failedPages: number; totalPages: number };
  archivePath?: string;
}

function buildScorecardPrBody(record: ScorecardRunRecord, perPage: PerPageDetail[], options: ScorecardPrBodyOptions): string {
  const { dryRun, held, archivePath } = options;
  const metricRows = record.metrics.map((m) => `| ${m.name} | ${m.value}/${m.maximum} | ${m.status} |`).join('\n');
  const pageRows = perPage
    .map(
      (p) =>
        `| ${p.url} | ${p.axeViolations} | ${readingBudgetCell(p.readingBudget)} | ${p.lighthouseSkipped ? 'not run' : agenticCell(p.agenticChecks)} | ${
          p.lighthouseSkipped
            ? 'Lighthouse not run'
            : Object.entries(p.scores)
                .map(([k, v]) => `${k}: ${v}`)
                .join(', ')
        } |`,
    )
    .join('\n');
  const budgetLine = record.readingBudget
    ? `Reading budget, lowest content share of an agent's first 8,000 characters across ${record.readingBudget.pages} page(s): ` +
      `${record.readingBudget.text.lowest}% as text on ${record.readingBudget.text.url}` +
      (record.readingBudget.markdown
        ? `, ${record.readingBudget.markdown.lowest}% as markdown on ${record.readingBudget.markdown.url}.`
        : '; no markdown twin on any page.')
    : 'Reading budget: not measured on this run.';

  const lines: string[] = [];
  if (dryRun) {
    lines.push(
      '> **DRY RUN — do not merge.** This PR exists to verify the Scorecard publish mechanics and will be closed.',
      '',
    );
  }
  if (held) {
    lines.push(
      `> **Held for Matt.** ${held.failedPages} of ${held.totalPages} page(s) could not be audited, so Steward ` +
        'leaves this pull request open and does not merge it. Merge it by hand if the numbers are right, or close it. ' +
        'The next healthy night publishes its own pull request.',
      '',
    );
  }
  lines.push(
    `**Scorecard run \`${record.id}\`** — ${record.entry}`,
    '',
    record.commentary,
    '',
    '| Metric | Score | Status |',
    '|---|---|---|',
    metricRows,
    '',
    `Scope: ${record.scope} · Tools: ${record.tools.join(', ')}`,
    '',
    budgetLine,
    '',
    '<details><summary>Per-page detail</summary>',
    '',
    '| URL | Axe violations | First read, text / markdown | Agent checks | Scores |',
    '|---|---|---|---|---|',
    pageRows,
    '',
    '</details>',
    '',
    ...(archivePath ? [`This pull request also adds the run's per-page record, \`${archivePath}\`.`, ''] : []),
    '---',
    '',
    dryRun
      ? '*Opened by the Scorecard workflow. Steward does not merge a dry run.*'
      : held
        ? '*Opened by the Scorecard workflow. Held: Steward does not merge this one.*'
        : '*Opened by the Scorecard workflow. Steward merges it after the checks pass.*',
  );
  return lines.join('\n');
}

function assertTimelessCommentary(record: Omit<ScorecardRunRecord, 'id'>): void {
  const checks: Array<{ label: string; text: string }> = [
    { label: 'commentary', text: record.commentary },
    ...record.metrics.map((m) => ({ label: `${m.name} description`, text: m.description })),
  ];
  for (const { label, text } of checks) {
    const result = validateCommentary(text);
    if (!result.ok) {
      throw ApplicationFailure.nonRetryable(
        `scorecard ${label} reads as present-relative, not timeless (found: ${result.matches.join(', ')}): "${text}"`,
        'CommentaryNotTimeless',
      );
    }
  }
}

const PUBLISH_ATTEMPT_MARGIN_MS = 15_000;

function attemptSignal(): AbortSignal {
  const { cancellationSignal, info } = Context.current();
  return AbortSignal.any([
    cancellationSignal,
    AbortSignal.timeout(Math.max(0, info.startToCloseTimeoutMs - PUBLISH_ATTEMPT_MARGIN_MS)),
  ]);
}

async function publishedRunUrl(branch: string, id: string, base: string): Promise<string> {
  const owner = GITHUB_REPO.split('/')[0];
  const pulls = await gh(`/repos/${GITHUB_REPO}/pulls?head=${encodeURIComponent(`${owner}:${branch}`)}&state=closed`);
  const merged = (pulls as Array<{ title: string; html_url: string; merged_at: string | null }>).find(
    (pull) => pull.merged_at !== null && pull.title === `Scorecard: ${id}`,
  );
  return merged?.html_url ?? `https://github.com/${GITHUB_REPO}/blob/${base}/${SCORECARD_RUNS_PATH}`;
}

export async function publishScorecardRun(input: PublishScorecardRunInput): Promise<PublishScorecardRunResult> {
  const signal = attemptSignal();
  assertTimelessCommentary(input.record);
  const branch = `steward/scorecard-${input.record.iso}`;

  const base = await defaultBranch();
  const baseSha = await branchSha(base);

  const runsFile = await readRepoFile(SCORECARD_RUNS_PATH, baseSha);
  if (!runsFile) {
    throw ApplicationFailure.nonRetryable(
      `${SCORECARD_RUNS_PATH} does not exist on ${base}. The run-log is seeded, not created here.`,
      'NotFound',
    );
  }
  const existing = parseRunLog(runsFile.text, base);

  const { iso, timestamp } = input.record;
  const published = timestamp ? existing.find((run) => run.iso === iso && run.timestamp === timestamp) : undefined;
  if (published) {
    const prUrl = await publishedRunUrl(branch, published.id, base);
    log.info({ activity: 'publishScorecardRun', id: published.id, prUrl }, 'an earlier attempt already published this run');
    return { branch, prUrl, id: published.id, committed: true };
  }

  const id = uniqueId(iso, existing);
  const record: ScorecardRunRecord = { ...input.record, id };
  const files = [{ path: SCORECARD_RUNS_PATH, text: JSON.stringify([record, ...existing], null, 2) + '\n' }];

  let archivePath: string | undefined;
  let archiveId: string | undefined;
  if (input.archive) {
    for (let n = 1; ; n++) {
      archiveId = n === 1 ? id : `${id}-${n}`;
      archivePath = `${SCORECARD_ARCHIVE_REL}/${archiveId}.json`;
      if (!(await readRepoFile(archivePath, baseSha))) break;
    }
    const archived: ScorecardArchiveRecord = {
      ...record,
      archiveId,
      perPage: input.perPage,
      decision: input.archive.decision,
      reason: input.archive.reason,
    };
    files.push({ path: archivePath, text: JSON.stringify(archived, null, 2) + '\n' });
  }
  const headSha = await commitFiles({ parent: baseSha, message: `chore(scorecard): publish ${id} run`, files });
  await resetBranch(branch, headSha, GITHUB_REPO, signal);

  const prUrl = await openOrUpdatePr({
    branch,
    base,
    title: `${input.dryRun ? '[dry run] ' : ''}Scorecard: ${id}`,
    body: buildScorecardPrBody(record, input.perPage, {
      dryRun: input.dryRun === true,
      held: input.held,
      archivePath,
    }),
    draft: input.dryRun === true,
    signal,
  });
  log.info(
    { activity: 'publishScorecardRun', id, prUrl, branch, archivePath, held: input.held !== undefined },
    'scorecard PR open',
  );

  return {
    branch,
    prUrl,
    id,
    prNumber: pullNumberFromUrl(prUrl),
    headSha,
    committed: true,
    ...(archivePath ? { archivePath, archiveId } : {}),
  };
}

export async function readScorecardPrChecks(headSha: string): Promise<ScorecardChecksResult> {
  const runs = await gh(`/repos/${GITHUB_REPO}/commits/${headSha}/check-runs?per_page=100`);
  const list: CheckRunLike[] = (runs?.check_runs ?? []).map((r: CheckRunLike) => ({
    name: r.name,
    status: r.status,
    conclusion: r.conclusion,
  }));
  return evaluateScorecardChecks(list);
}

export interface MergeScorecardPrInput {
  prNumber: number;
  branch: string;
  expectedHeadSha: string;
  archivePath?: string;
}

export async function mergeScorecardPr(input: MergeScorecardPrInput): Promise<ScorecardMergeOutcome> {
  const repo = GITHUB_REPO;
  const data = await gh(`/repos/${repo}/pulls/${input.prNumber}`);
  const pull = {
    state: String(data.state),
    merged: data.merged === true,
    draft: data.draft === true,
    mergeCommitSha: (data.merge_commit_sha as string | null) ?? null,
    headRef: String(data.head?.ref),
    headSha: String(data.head?.sha),
    headRepo: (data.head?.repo?.full_name as string | undefined) ?? null,
    baseRef: String(data.base?.ref),
  };
  const base = await defaultBranch();
  const expectation = { branch: input.branch, expectedHeadSha: input.expectedHeadSha, defaultBranch: base, repo };

  if (pull.merged && pull.mergeCommitSha) {
    if (pull.headSha === input.expectedHeadSha && pull.headRef === input.branch) {
      log.info({ activity: 'mergeScorecardPr', pr: input.prNumber, mergeSha: pull.mergeCommitSha }, 'already merged');
      return { merged: true, mergeSha: pull.mergeCommitSha };
    }
    return { merged: false, condition: 'head-moved', detail: `the pull request merged from ${pull.headSha}, not the run's ${input.expectedHeadSha}` };
  }

  const identity = checkPullIdentity(pull, expectation);
  if (identity) return identity;

  const files = await gh(`/repos/${repo}/pulls/${input.prNumber}/files?per_page=100`);
  const changed = (Array.isArray(files) ? files : []).map((f: { filename: string; status?: string }) => ({
    filename: f.filename,
    status: f.status,
  }));
  const diff = checkChangedFiles(changed, {
    runLogPath: SCORECARD_RUNS_PATH,
    archivePath: input.archivePath,
    archiveDir: SCORECARD_ARCHIVE_REL,
  });
  if (diff) return diff;

  const checks = await readScorecardPrChecks(input.expectedHeadSha);
  const unready = checksRefusal(checks);
  if (unready) return unready;

  const res = await ghResponse(`/repos/${repo}/pulls/${input.prNumber}/merge`, {
    method: 'PUT',
    body: JSON.stringify({ merge_method: 'merge', sha: input.expectedHeadSha }),
  });
  if (res.ok) {
    log.info({ activity: 'mergeScorecardPr', pr: input.prNumber, mergeSha: res.body.sha }, 'scorecard PR merged');
    return { merged: true, mergeSha: String(res.body.sha) };
  }
  const message = String(res.body?.message ?? `HTTP ${res.status}`);
  if (res.status === 409 && /head branch was modified/i.test(message)) {
    return { merged: false, condition: 'head-moved', detail: message };
  }
  return { merged: false, condition: 'github-refused', detail: `GitHub ${res.status}: ${message}` };
}

export interface ScorecardArchiveRecord {
  id: string;
  archiveId?: string;
  iso: string;
  timestamp?: string;
  scope: string;
  tools: string[];
  entry: string;
  commentary: string;
  metrics: ScorecardMetric[];
  perPage: PerPageDetail[];
  decision: 'open-pr' | 'no-op';
  reason: string;
  prUrl?: string;
  dryRun?: boolean;
}

export interface ArchiveScorecardRunResult {
  archivePath: string;
  archiveId: string;
  committed: boolean;
}

const ARCHIVE_MOVED_RETRIES = 3;

function archiveJson(record: ScorecardArchiveRecord, archiveId: string): string {
  return JSON.stringify({ ...record, archiveId }, null, 2) + '\n';
}

async function findArchiveName(
  record: ScorecardArchiveRecord,
  ref: string,
): Promise<{ archiveId: string; archivePath: string; written: boolean }> {
  for (let n = 1; ; n++) {
    const archiveId = n === 1 ? record.id : `${record.id}-${n}`;
    const archivePath = `${SCORECARD_ARCHIVE_REL}/${archiveId}.json`;
    const file = await readRepoFile(archivePath, ref);
    if (!file) return { archiveId, archivePath, written: false };
    if (file.text === archiveJson(record, archiveId)) return { archiveId, archivePath, written: true };
  }
}

export async function archiveScorecardRun(record: ScorecardArchiveRecord): Promise<ArchiveScorecardRunResult> {
  if (record.dryRun) {
    log.info(
      { activity: 'archiveScorecardRun', id: record.id, decision: record.decision, record },
      'dry run — the archive record was computed and logged, not committed (spec §4.2 step 4)',
    );
    return { archivePath: '', archiveId: record.id, committed: false };
  }

  const base = await defaultBranch();
  const merged = await findArchiveName(record, base);
  if (merged.written) {
    log.info(
      { activity: 'archiveScorecardRun', id: record.id, archiveId: merged.archiveId, branch: base },
      "an earlier attempt's record is already on the default branch; nothing to write",
    );
    return { archivePath: merged.archivePath, archiveId: merged.archiveId, committed: true };
  }
  await ensureBranch(SCORECARD_ARCHIVE_BRANCH, await branchSha(base));

  const latestPath = `${SCORECARD_ARCHIVE_REL}/latest.json`;
  let archiveId = record.id;
  let archivePath = '';
  let moved = 0;
  for (;;) {
    const head = await branchSha(SCORECARD_ARCHIVE_BRANCH);
    const name = await findArchiveName(record, SCORECARD_ARCHIVE_BRANCH);
    ({ archiveId, archivePath } = name);
    if (name.written) break;
    const json = archiveJson(record, archiveId);
    const commit = await commitFiles({
      parent: head,
      message: `chore(scorecard): archive ${archiveId}`,
      files: [
        { path: archivePath, text: json },
        { path: latestPath, text: json },
      ],
    });
    if (await fastForwardBranch(SCORECARD_ARCHIVE_BRANCH, commit)) break;
    if (++moved > ARCHIVE_MOVED_RETRIES) {
      throw new Error(
        `${SCORECARD_ARCHIVE_BRANCH} moved under ${ARCHIVE_MOVED_RETRIES + 1} archive attempts in a row; giving up.`,
      );
    }
    log.info({ activity: 'archiveScorecardRun', id: record.id, moved }, 'archive branch moved — rebuilding from a fresh read');
  }

  await openOrUpdatePr({
    branch: SCORECARD_ARCHIVE_BRANCH,
    base,
    title: 'Scorecard archive: per-run detail',
    body:
      'Per-run Scorecard records — public metrics plus the per-page raw scores the ' +
      'public run-log never carries (spec §5.2).\n\n' +
      'A run that publishes carries its record in its own `Scorecard: <id>` PR. This branch ' +
      'holds the records of runs that opened no such PR: a manual run with nothing to publish, ' +
      'a night where every page failed, or a night measured by two Lighthouse versions. ' +
      'Merge this whenever; nothing waits on it. Merging puts these records on the default ' +
      'branch and deletes the branch, and the next such run cuts a new one.\n\n' +
      `Most recent record: \`${archiveId}\` (${record.decision}).\n\n` +
      '---\n\n' +
      '*Opened by the Scorecard workflow. Steward does not merge this one; merge or close it by hand.*',
  });

  log.info(
    {
      activity: 'archiveScorecardRun',
      id: record.id,
      archiveId,
      decision: record.decision,
      archivePath,
      branch: SCORECARD_ARCHIVE_BRANCH,
    },
    archiveId === record.id
      ? 'scorecard run archived'
      : 'scorecard run archived under a suffixed id — the day was already taken',
  );
  return { archivePath, archiveId, committed: true };
}
