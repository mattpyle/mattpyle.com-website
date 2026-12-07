import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import fsSync from 'node:fs';
import path from 'node:path';
import {
  Client,
  Connection,
  WorkflowFailedError,
  WorkflowNotFoundError,
  type ScheduleOptions,
  type WorkflowHandle,
  type WorkflowExecutionInfo,
} from '@temporalio/client';
import { Command } from 'commander';
import { INSTALLED_BY_SHIM_ENV, REINSTALL_EXIT_CODE } from '../scripts/shim-decision.mjs';
import {
  ENABLE_AI_TELLS,
  ENABLE_BUILD_AUDIT,
  ENABLE_EPRIME_ALTERNATIVES,
  ENABLE_PUBLISH_LEG,
  ENABLE_TELL_CITATIONS,
  MCP_ALLOWED_HOSTS,
  MCP_HOST,
  MCP_PORT,
  NAMESPACE,
  ARGUS_REPO,
  FINDINGS_DEFAULT_SITE,
  QUEUE_AUDIT,
  QUEUE_FINDINGS,
  QUEUE_LIGHT,
  temporalConnectionOptions,
  WEB_UI,
  SITEMAP_URL,
  SCORECARD_MAX_AGE_DAYS_DEFAULT,
  SCORECARD_RUNS_PATH,
  STEWARD_TIMEZONE,
  REPO_ROOT,
  STEWARD_DIR,
  SITE_DIR,
  postRelPath,
  workflowIdFor,
  isValidSlug,
  parseWorkflowId,
  isCollection,
  COLLECTIONS,
  type Collection,
} from './config.js';
import type { ReviewStateResult, Verdict } from './lib/report.js';
import {
  describeMissingReport,
  readArchivedReport,
  readLatestReport,
  readPostState,
} from './lib/read-report.js';
import { BOLD, DIM, GREEN, RED, RESET, paint, renderReport } from './lib/render-report.js';
import { deriveInboxHint } from './lib/inbox.js';
import { cleanupPublishedTwin } from './lib/cleanup.js';
import { promoteReviews } from './lib/promote-reviews.js';
import { runKeysGenerate } from './lib/signing-keys-cli.js';
import {
  reviewPost,
  approve as approveSignal,
  reject as rejectSignal,
  applyPatches as applyPatchesSignal,
  rereview as rereviewSignal,
  getReviewState,
} from './workflows/review-post.js';
import { scorecardAuditWorkflow } from './workflows/scorecard-audit.js';
import { FixRefused, followFix } from './lib/finding-fix.js';
import { RetestRefused, requestRetest } from './lib/finding-retest.js';
import { ResumeRefused, parkedElsewhereLine, parkedRun, requestResume, resumedLine } from './lib/finding-resume.js';
import { MeasureNowRefused, measuredNowLine, requestMeasureNow } from './lib/finding-measure-now.js';
import {
  FIX_NEXT_STEP,
  finishVerify,
  fixStarted,
  launchVerify,
  readPrState,
  requestFindingFix,
  startVerify,
} from './lib/finding-actions.js';
import {
  CLI_APPROVE_REASON,
  FindingVerdictError,
  sendFindingVerdict as sendVerdict,
  type FindingVerdictResult,
} from './lib/finding-verdict.js';
import {
  LIFECYCLE_CANCEL_WAIT_MS,
  VerifyRefused,
  parseScratchRoot,
  recordHandFix,
} from './lib/finding-verify.js';
import { gh, ghText } from './lib/github.js';
import {
  applyHandVerifies,
  buildReportRow,
  readRunGitHub,
  readRunHistory,
  readVerifyHistory,
  renderFindingReport,
  type HandVerify,
  type ReportRow,
  type RunFacts,
} from './lib/finding-report.js';
import {
  SCORECARD_SCHEDULE_ACTIONS,
  SCORECARD_SCHEDULE_DEFAULT_AT,
  buildScorecardScheduleOptions,
  isScorecardScheduleAction,
  parseTimeOfDay,
  runScorecardScheduleAction,
  type TimeOfDay,
} from './lib/scorecard-schedule.js';
import { validateCommentary, type ScorecardRunRecord } from './lib/scorecard-aggregate.js';
import {
  findingWorkflowId,
  isFindingSlug,
  parsePrUrl,
  pendingActivityLine,
  nextMeasurementLine,
  stepLine,
  runStateLines,
  verifySourceLabel,
  verifyStamp,
  waitingReasonLine,
  type FindingVerdict,
  type RunEnd,
} from './lib/findings.js';
import { parseFindingKey, resolveFinding, resolveFindingKey } from './lib/finding-key.js';
import {
  readFinding,
  readFindingsIndex,
  writeFindingFix,
} from './activities/findings.js';
import {
  verifyFindingStateQuery,
  type VerifyFindingResult,
} from './workflows/verify-finding.js';
import {
  RECHECK_SCHEDULE_ACTIONS,
  RECHECK_EXECUTION_TIMEOUT,
  buildRecheckScheduleOptions,
  isRecheckScheduleAction,
  runRecheckScheduleAction,
} from './lib/recheck-schedule.js';
import { recheckWorkflowId, summariseRecheck } from './lib/findings-recheck.js';
import { recheckFindingsWorkflow } from './workflows/recheck-findings.js';
import { findingStateQuery, type FindingState, type FindingWorkflowResult } from './workflows/finding.js';
import { dispatchStateQuery } from './workflows/fix-dispatch.js';
import { dispatchWorkflowId, slotBlocker, waitingSlotLine, type DispatchState } from './lib/fix-dispatch.js';

/**
 * `audit-url`'s default time budgets, per tier.
 *
 * The fast tier is a dozen HTTP round trips and 120s is generous for it. The
 * deep tier launches a browser per sampled page, and 120s would spend the whole
 * budget before the second page started — the default has to match what the
 * default run actually does.
 */
const FAST_BUDGET_SECONDS = 120;
const DEEP_BUDGET_SECONDS = 420;

async function client(): Promise<Client> {
  const connection = await Connection.connect(temporalConnectionOptions());
  return new Client({ connection, namespace: NAMESPACE });
}

function deepLink(slug: string, collection: Collection = 'writing'): string {
  return `${WEB_UI}/namespaces/${NAMESPACE}/workflows/${workflowIdFor(slug, collection)}`;
}

/** Parses the `<collection>` argument shared by the audit verb. */
function parseCollection(value: string): Collection {
  if (!isCollection(value)) {
    fail(`Unknown collection "${value}". Expected one of: ${COLLECTIONS.join(', ')}.`);
  }
  return value;
}

const SLUG_HELP = 'content slug — lowercase kebab-case, e.g. hello-world';

/**
 * Commander argument coercion, wired into every `<slug>` argument so the check
 * is uniform rather than remembered per command.
 *
 * `postRelPath` enforces this too, and that is the load-bearing guard (see
 * `assertValidSlug` in config.ts — an unvalidated slug traverses out of the
 * content collections and into the private docs, which then go to the LLM).
 * This one exists so the operator gets a one-line message at parse time instead
 * of a failed activity and a stack trace several seconds into a workflow.
 */
function parseSlug(value: string): string {
  if (!isValidSlug(value)) {
    fail(
      `Invalid slug "${value}". Slugs are lowercase kebab-case and name an entry ` +
        `inside a content collection — no paths, no traversal, no ".md".`,
    );
  }
  return value;
}

async function fetchReport(c: Client, slug: string, collection: Collection = 'writing') {
  const handle = c.workflow.getHandle(workflowIdFor(slug, collection));
  const state = await handle.query(getReviewState);
  return { handle, state };
}

/**
 * Spec §10 rendering: plain text, no TUI framework.
 *
 * The report itself (header, findings, patches, build audit, next hint) is
 * `renderReport` — the same pure renderer `steward report` calls — so this
 * function only adds the workflow-state framing that isn't part of the
 * archived report: the live state name, the deep link, a stale reason, and the
 * report's path. When no report has been archived yet (mid fan-out), it falls
 * back to the workflow query's own `summary`.
 */
async function render(
  c: Client,
  slug: string,
  state: ReviewStateResult,
  collection: Collection = 'writing',
) {
  const report = await readArchivedReport(state);
  const label = collection === 'writing' ? slug : `${collection}/${slug}`;
  console.log('');
  console.log(`  ${label}  —  workflow state: ${state.state}`);
  console.log(`  ${deepLink(slug, collection)}`);

  if (report) {
    console.log(renderReport(report));
  } else {
    console.log('');
    if (state.summary) console.log(`  ${state.summary}`);
    console.log('');
  }

  if (state.staleReason) {
    console.log('');
    console.log(`  ! ${state.staleReason}`);
  }
  if (state.reportPath) {
    console.log('');
    console.log(`  report: ${state.reportPath}`);
  }
  console.log('');
}

/**
 * Finds an audit-mode review of `slug` in any collection, if one exists.
 *
 * Deliberately queries every collection rather than taking one as an argument:
 * `apply` is invoked with a bare slug, and the failure this guards against is a
 * human reaching for the verb they know from gate reviews. Refusing only when
 * they happen to name the right collection would miss exactly that case.
 */
async function findAuditedReport(
  c: Client,
  slug: string,
): Promise<{ collection: Collection; reportPath?: string } | null> {
  for (const collection of COLLECTIONS) {
    let state: ReviewStateResult;
    try {
      const handle = c.workflow.getHandle(workflowIdFor(slug, collection));
      state = await handle.query(getReviewState);
    } catch {
      // No workflow for this collection, or it predates the query — not an audit.
      continue;
    }
    // Deliberately outside the catch: per design rule 11, an unreadable report
    // for a workflow that *does* exist is a bug, not an absence, and must not be
    // downgraded to "not an audit" — that would let `apply` proceed against
    // content the audit was supposed to protect.
    const report = await readArchivedReport(state);
    if (report?.mode === 'audit') return { collection, reportPath: state.reportPath };
  }
  return null;
}

const TERMINAL: ReviewStateResult['state'][] = [
  'approved',
  // An audit completes on its own the moment the report is archived — it is
  // terminal without any human decision, which is the whole point of the mode.
  'audited',
  'published',
  'rejected',
  'failed',
];

async function pollUntil(
  c: Client,
  slug: string,
  wanted: (s: ReviewStateResult) => boolean,
  intervalMs = 1000,
  timeoutMs = 15 * 60 * 1000,
  collection: Collection = 'writing',
): Promise<ReviewStateResult> {
  const handle = c.workflow.getHandle(workflowIdFor(slug, collection));
  const deadline = Date.now() + timeoutMs;
  let last = '';
  for (;;) {
    const state = await handle.query(getReviewState);
    if (state.state !== last) {
      if (last) console.log(`  → ${state.state}`);
      last = state.state;
    }
    if (wanted(state)) return state;
    if (Date.now() > deadline) throw new Error(`Timed out waiting on ${slug} (last state: ${state.state})`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

function fail(message: string): never {
  console.error(`\n  ${message}\n`);
  process.exit(1);
}

const program = new Command();
program.name('steward').description('Editorial agent for mattpyle.com').version('0.1.0');

program
  .command('review')
  .argument('<slug>', SLUG_HELP, parseSlug)
  .option('--skip-build-audit', 'skip the heavy build+audit pass (SHOW_DRAFTS build, axe, Lighthouse)')
  .option(
    '--ai-tells',
    'add the LLM ai-tells pass and its composite score (unvalidated — see spec §9.2). ' +
      'The deterministic citations run without this.',
  )
  .description('Start a review and render the report when the fan-out finishes')
  .action(async (slug: string, opts: { skipBuildAudit?: boolean; aiTells?: boolean }) => {
    const c = await client();
    const workflowId = workflowIdFor(slug);

    // "Already open" has to be decided by the execution *status*, not by whether
    // a query succeeds: a completed, terminated, or failed workflow still answers
    // `getReviewState` perfectly happily, so a query-based guard permanently
    // refuses to start a second review of any slug ever reviewed.
    try {
      const description = await c.workflow.getHandle(workflowId).describe();
      if (description.status.name === 'RUNNING') {
        const existing = await c.workflow.getHandle(workflowId).query(getReviewState);
        fail(
          `A review of "${slug}" is already open (state: ${existing.state}).\n  Use \`steward status ${slug}\`, or send \`rereview\` to re-run against the current file.`,
        );
      }
    } catch (err) {
      if (!(err instanceof WorkflowNotFoundError) && !/not found|no such workflow/i.test(String(err))) {
        throw err;
      }
    }

    await c.workflow.start(reviewPost, {
      workflowId,
      taskQueue: QUEUE_LIGHT,
      // Duplicates while a review is *open* are refused by the status guard
      // above. Once a review has closed, starting a new one for the same slug is
      // the normal case (the post got edited), so the server-side policy must
      // allow it — ALLOW_DUPLICATE_FAILED_ONLY would permanently lock out any
      // slug whose review completed.
      workflowIdReusePolicy: 'ALLOW_DUPLICATE',
      // Both gates collapse to one boolean here, because the workflow sandbox
      // cannot read config: the phase gate turns the pass on at all, and the
      // flag lets a human skip it for a fast mechanical-only review.
      args: [
        {
          slug,
          collection: 'writing',
          mode: 'gate',
          skipBuildAudit: opts.skipBuildAudit === true || !ENABLE_BUILD_AUDIT,
          // Resolved here, never read in the workflow — design rule 10. The
          // flag turns the pass on at all; the CLI option turns it on for one
          // run without a config change, which is what the validation study
          // needs (it must not flip a global while a review sits parked).
          enableAiTells: opts.aiTells === true || ENABLE_AI_TELLS,
          // No CLI flag on purpose: the citations are free, deterministic, and
          // cite the line they fired on, so there is nothing to opt into. The
          // constant exists for the case where the pass itself turns out to be
          // unwanted, not as a cost control.
          enableTellCitations: ENABLE_TELL_CITATIONS,
          // Resolved here for the same reason, and read in the workflow as
          // `=== true` rather than defaulted, so a history predating the field
          // replays unchanged even though this config default is `true`.
          enableEprimeAlternatives: ENABLE_EPRIME_ALTERNATIVES,
        },
      ],
    });

    console.log(`  started ${workflowId}`);
    const state = await pollUntil(c, slug, (s) => s.state !== 'running');
    await render(c, slug, state);
    await c.connection.close();
  });

program
  .command('audit')
  .argument('<collection>', `one of: ${COLLECTIONS.join(', ')}`)
  .argument('<slug>', SLUG_HELP, parseSlug)
  .option('--skip-build-audit', 'skip the heavy build+audit pass (build, axe, Lighthouse)')
  .option(
    '--ai-tells',
    'add the LLM ai-tells pass and its composite score (unvalidated — see spec §9.2). ' +
      'The deterministic citations run without this.',
  )
  .description('Review already-published content. Advisory only — no verdict, no patches applied.')
  .action(async (collectionArg: string, slug: string, opts: { skipBuildAudit?: boolean; aiTells?: boolean }) => {
    const collection = parseCollection(collectionArg);
    const c = await client();
    const workflowId = workflowIdFor(slug, collection);

    try {
      const description = await c.workflow.getHandle(workflowId).describe();
      if (description.status.name === 'RUNNING') {
        fail(`A review of "${collection}/${slug}" is already open. Use \`steward status\`.`);
      }
    } catch (err) {
      if (!(err instanceof WorkflowNotFoundError) && !/not found|no such workflow/i.test(String(err))) {
        throw err;
      }
    }

    await c.workflow.start(reviewPost, {
      workflowId,
      taskQueue: QUEUE_LIGHT,
      workflowIdReusePolicy: 'ALLOW_DUPLICATE',
      args: [
        {
          slug,
          collection,
          mode: 'audit',
          skipBuildAudit: opts.skipBuildAudit === true || !ENABLE_BUILD_AUDIT,
          enableAiTells: opts.aiTells === true || ENABLE_AI_TELLS,
          enableTellCitations: ENABLE_TELL_CITATIONS,
          enableEprimeAlternatives: ENABLE_EPRIME_ALTERNATIVES,
        },
      ],
    });

    console.log(`  started ${workflowId} (audit)`);
    // An audit has no verdict to park on: it archives the report and completes.
    // A closed workflow still answers queries, so polling to the terminal state
    // is safe even if it finishes before the first poll.
    const state = await pollUntil(c, slug, (s) => TERMINAL.includes(s.state), 1000, 15 * 60 * 1000, collection);
    await render(c, slug, state, collection);
    console.log('  Advisory only. Findings are not applied — take them through your normal git flow.\n');
    await c.connection.close();
  });

program
  .command('status')
  .argument('<slug>', SLUG_HELP, parseSlug)
  .description('Query the current review state')
  .action(async (slug: string) => {
    const c = await client();
    // Only the *query* may be reported as "no review found". Rendering is outside
    // the catch on purpose (design rule 11): an unreadable archived report would
    // otherwise be misreported as a missing review, which is the same
    // path-bug-looks-like-absence failure the rule exists to stop.
    let state: ReviewStateResult;
    try {
      ({ state } = await fetchReport(c, slug));
    } catch (err) {
      fail(`No review found for "${slug}". Start one with \`steward review ${slug}\`.\n  (${String(err)})`);
    }
    await render(c, slug, state);
    await c.connection.close();
  });

program
  .command('report')
  .argument('<slug>', SLUG_HELP, parseSlug)
  .option(
    '--collection <name>',
    `one of: ${COLLECTIONS.join(', ')} (a flag here, a positional argument on \`review\`/\`audit\`)`,
    'writing',
  )
  .description(
    'Pretty-print the latest archived report for a slug — no live workflow needed. ' +
      'Reads `reviews/<collection>/<slug>/`, which is where `review` and `audit` archive; ' +
      '`score` writes elsewhere and produces no report.',
  )
  .action(async (slug: string, opts: { collection: string }) => {
    const collection = parseCollection(opts.collection);
    const report = await readLatestReport(collection, slug);
    if (!report) {
      // Which verb to name depends on the file, not on a guess: `review` is gate
      // mode and refuses a published post, so the old unconditional "run
      // `steward review`" sent the reader to a second refusal.
      fail(describeMissingReport(collection, slug, await readPostState(collection, slug)));
    }
    console.log(renderReport(report));
  });

/**
 * Every RUNNING `reviewPost` execution — the "OPEN reviews" `inbox` lists by
 * default.
 *
 * `WorkflowType='reviewPost' AND ExecutionStatus='Running'` is confirmed
 * reliable against this project's dev server (verified live, alongside a
 * `WorkflowId STARTS_WITH 'steward-review-'` variant that also works — see
 * the build log). The fallback below exists for a visibility store that
 * doesn't support `WorkflowType` in a custom query at all: list everything
 * running and filter by type in code rather than trust an untested query on
 * whatever server this actually runs against.
 */
async function listOpenReviews(c: Client): Promise<WorkflowExecutionInfo[]> {
  const results: WorkflowExecutionInfo[] = [];
  try {
    for await (const info of c.workflow.list({
      query: "WorkflowType='reviewPost' AND ExecutionStatus='Running'",
    })) {
      results.push(info);
    }
    return results;
  } catch {
    for await (const info of c.workflow.list({ query: "ExecutionStatus='Running'" })) {
      if (info.type === 'reviewPost') results.push(info);
    }
    return results;
  }
}

/** Same shape, most-recently-closed first, capped — `--all`'s second section. */
async function listClosedReviews(c: Client, limit: number): Promise<WorkflowExecutionInfo[]> {
  const results: WorkflowExecutionInfo[] = [];
  try {
    for await (const info of c.workflow.list({
      query: "WorkflowType='reviewPost' AND ExecutionStatus!='Running'",
    })) {
      results.push(info);
      if (results.length >= limit) break;
    }
  } catch {
    for await (const info of c.workflow.list({ query: "ExecutionStatus!='Running'" })) {
      if (info.type !== 'reviewPost') continue;
      results.push(info);
      if (results.length >= limit) break;
    }
  }
  return results;
}

interface InboxRow {
  label: string;
  state: string;
  overall?: Verdict;
  hint: string;
  yourTurn: boolean;
  deepLink: string;
  /** True when the worker was unreachable and this row is server-truth-only. */
  degraded: boolean;
}

/**
 * Resolves one row. `getReviewState` is worker-executed (queries always are),
 * so a down worker fails it — caught here and degraded to `describe()`,
 * server-side truth that needs no worker at all (rule 5 of the brief; mirrors
 * how `status`'s README troubleshooting entry already treats this).
 */
async function inboxRow(c: Client, info: WorkflowExecutionInfo): Promise<InboxRow> {
  const { slug, collection } = parseWorkflowId(info.workflowId);
  const label = collection === 'writing' ? slug : `${collection}/${slug}`;
  const link = deepLink(slug, collection);
  const handle = c.workflow.getHandle(info.workflowId, info.runId);

  let state: ReviewStateResult;
  try {
    state = await handle.query(getReviewState);
  } catch {
    const description = await handle.describe();
    return {
      label,
      state: description.status.name,
      hint: '(worker not running — start it for the verdict, hint, and findings)',
      yourTurn: false,
      deepLink: link,
      degraded: true,
    };
  }

  // Only the parked-mid-publish shape needs the PR URL, and it comes from the
  // archived report, not from parsing `staleReason` text — the report schema
  // is the stable source, free text is not. Design rule 11: this must not be
  // swallowed into a blank hint on failure, so it is not wrapped in a catch —
  // a broken archive read here is a real bug and should crash the command.
  const prUrl =
    state.state === 'publishing' && state.staleReason
      ? (await readArchivedReport(state))?.publish.prUrl
      : undefined;

  const { yourTurn, hint } = deriveInboxHint({ state: state.state, staleReason: state.staleReason, prUrl });

  return { label, state: state.state, overall: state.overall, hint, yourTurn, deepLink: link, degraded: false };
}

program
  .command('inbox')
  .option('--all', 'also list recently-closed reviews below the open table')
  .description('One row per open review across every slug — what is waiting on you, sorted to the top')
  .action(async (opts: { all?: boolean }) => {
    const c = await client();
    const openInfos = await listOpenReviews(c);

    if (openInfos.length === 0) {
      console.log('\n  No open reviews.\n');
    } else {
      const rows = await Promise.all(openInfos.map((info) => inboxRow(c, info)));
      rows.sort((a, b) => Number(b.yourTurn) - Number(a.yourTurn) || a.label.localeCompare(b.label));

      const yourTurnCount = rows.filter((r) => r.yourTurn).length;
      const anyDegraded = rows.some((r) => r.degraded);

      console.log(
        `\n  ${rows.length} review${rows.length === 1 ? '' : 's'} open  ·  ${yourTurnCount} waiting on you\n`,
      );
      const slugW = Math.max(...rows.map((r) => r.label.length), 4);
      const stateW = Math.max(...rows.map((r) => r.state.length), 5);
      const overallW = 7;
      for (const r of rows) {
        console.log(
          `  ${r.label.padEnd(slugW)}  ${r.state.padEnd(stateW)}  ${(r.overall ?? '—').padEnd(overallW)}  ${r.hint}`,
        );
        console.log(`  ${' '.repeat(slugW)}  ${r.deepLink}`);
      }
      console.log('');
      if (anyDegraded) {
        console.log('  ! Worker not running for one or more reviews — start it (`steward up`) for full detail.\n');
      }
    }

    if (opts.all) {
      const closed = await listClosedReviews(c, 20);
      console.log(`  --- recently closed (up to 20) ---\n`);
      if (closed.length === 0) {
        console.log('  None.\n');
      } else {
        for (const info of closed) {
          const { slug, collection } = parseWorkflowId(info.workflowId);
          const label = collection === 'writing' ? slug : `${collection}/${slug}`;
          console.log(`  ${label.padEnd(30)}  ${info.status.name.padEnd(10)}  ${info.closeTime?.toISOString() ?? '—'}`);
        }
        console.log('');
      }
    }

    await c.connection.close();
  });

program
  .command('stats')
  .description('Count archived reviews and E-Prime density (README operational rule 4)')
  .option('--tells', 'show ai-tells scores and per-100-word tell densities instead')
  .action(async (opts: { tells?: boolean }) => {
    const { collectStats } = await import('./lib/stats.js');
    const stats = await collectStats();
    const qualifying = stats.filter((s) => s.qualifies);

    if (opts.tells) {
      const { TELL_CATEGORIES } = await import('./lib/tells.js');
      const scored = stats.filter((s) => s.tellCounts !== null);

      console.log('');
      if (scored.length === 0) {
        console.log('  No archived review carries an ai_tells pass yet.');
        console.log('  Run a review or audit with --ai-tells to produce one.\n');
        return;
      }

      // Composite + the two aggregates, sorted by composite descending. RANK is
      // the unit of comparison across collections, never the raw score gap.
      console.log('  slug                        collection  words  score  all/100w  voice/100w  fmt/100w');
      for (const s of [...scored].sort((a, b) => (b.aiLikenessScore ?? 0) - (a.aiLikenessScore ?? 0))) {
        console.log(
          `  ${s.slug.padEnd(26)}  ${s.collection.padEnd(10)}  ${String(s.words).padStart(5)}  ` +
            `${String(s.aiLikenessScore ?? '—').padStart(5)}  ` +
            `${String(s.tellTotalPer100 ?? '—').padStart(8)}  ` +
            `${String(s.voiceTellsPer100 ?? '—').padStart(10)}  ` +
            `${String(s.formatTellsPer100 ?? '—').padStart(8)}`,
        );
      }

      console.log('');
      console.log('  Per-category findings per 100 words:');
      console.log(`  ${'slug'.padEnd(26)}  ${TELL_CATEGORIES.map((c) => c.slice(0, 9).padStart(9)).join(' ')}`);
      for (const s of scored) {
        console.log(
          `  ${s.slug.padEnd(26)}  ` +
            TELL_CATEGORIES.map((c) => String(s.tellsPer100?.[c] ?? '—').padStart(9)).join(' '),
        );
      }

      console.log('');
      console.log('  Raw counts are deliberately NOT shown across collections: the corpus has a ~9x');
      console.log('  genre gap in length, so a per-file total measures length first. Compare by RANK.');
      console.log('');
      return;
    }

    console.log('');
    console.log('  slug                        collection  mode   E-Prime  words  /100w  qualifies');
    for (const s of stats) {
      console.log(
        `  ${s.slug.padEnd(26)}  ${s.collection.padEnd(10)}  ${s.mode.padEnd(5)}  ` +
          `${String(s.ePrimeHits).padStart(7)}  ${String(s.words).padStart(5)}  ` +
          `${(s.ePrimePer100 ?? '—').toString().padStart(5)}  ${s.qualifies ? 'yes' : 'no'}`,
      );
    }
    console.log('');
    console.log(`  Qualifying reviews (writing · gate · not a fixture): ${qualifying.length} of 3`);
    if (qualifying.length >= 3) {
      const totalHits = qualifying.reduce((n, s) => n + s.ePrimeHits, 0);
      const totalWords = qualifying.reduce((n, s) => n + s.words, 0);
      const density = totalWords ? ((totalHits / totalWords) * 100).toFixed(2) : '—';
      console.log('');
      console.log(`  → Re-decide write-good.E-Prime. Density across qualifying reviews: ${density} hits/100 words.`);
      console.log('    Compare against PROSE baselines, not the Phase 1b 8.8/file figure — see README rule 4.');
    }
    console.log('');
  });

program
  .command('tells')
  .argument('<file>', 'path to a markdown file — repo-relative or absolute')
  .description('Deterministic tell citations for one file. No workflow, no worker, no API call.')
  .action(async (fileArg: string) => {
    // Lazy, like `suggest`/`score`/`study`: this verb must not drag in the
    // Temporal client, and the import graph is what keeps "no API call" a
    // property rather than a promise — nothing reachable from here imports
    // `lib/llm.ts`.
    const { computeDeterministicTells } = await import('./lib/tells.js');
    const { bodyWordCount, groupTellCitations, formatTellGroup } = await import(
      './lib/tell-citations.js'
    );
    const { REPO_ROOT } = await import('./config.js');
    const fsp = await import('node:fs/promises');
    const nodePath = await import('node:path');

    // **An arbitrary path is accepted here, and only here, on purpose.** Every
    // other verb resolves content through `postRelPath` precisely so a slug can
    // never traverse out of the content collections and send a private document
    // to a rubric (`agents/steward/CLAUDE.md` §4). That guard protects the
    // *network*, and this verb makes no network call: it reads the file, runs
    // five regexes, and prints. Scanning the private vault with local code is
    // explicitly the sanctioned way to benchmark it. Keep it that way — the
    // moment anything here calls a model, it needs `postRelPath` back.
    const abs = nodePath.isAbsolute(fileArg) ? fileArg : nodePath.resolve(REPO_ROOT, fileArg);
    let text: string;
    try {
      text = await fsp.readFile(abs, 'utf8');
    } catch {
      fail(`No such file: ${abs}`);
    }

    const words = bodyWordCount(text);
    const findings = computeDeterministicTells(text);
    const groups = groupTellCitations(findings, words);
    const rel = nodePath.relative(REPO_ROOT, abs).split(nodePath.sep).join('/');

    console.log(`\n  ${BOLD}${rel}${RESET}  ·  ${words} body words\n`);
    console.log(
      `  ${BOLD}DETERMINISTIC TELLS${RESET} ${paint('(counted in code — no API call)', DIM)}`,
    );
    if (groups.length === 0) {
      console.log('      None fired.\n');
      return;
    }
    for (const group of groups) console.log(`      ${formatTellGroup(group)}`);

    console.log('');
    console.log(`  ${BOLD}CITATIONS${RESET}`);
    for (const f of findings) {
      console.log(`      ${paint(`line ${String(f.line).padStart(4)}`, DIM)}  ${f.category}`);
      console.log(`          "${f.excerpt}"`);
    }
    console.log('');
    console.log(
      `  ${paint('Citations only. Style is the author\'s call — nothing here is applied,', DIM)}`,
    );
    console.log(
      `  ${paint('and no composite score is computed (spec §9.2: that one failed validation).', DIM)}\n`,
    );
  });

program
  .command('audit-url')
  .argument('<url>', 'the site to audit — https://example.com, or just example.com')
  .description(
    'Agent-readiness checks against any site: robots, sitemap, llms.txt, agents.md, markdown ' +
      'negotiation, then Lighthouse and axe over a few rendered pages. No worker, no Temporal.',
  )
  .option('--json <path>', 'where to write the canonical JSON result')
  .option('--out <path>', 'where to write the markdown summary')
  .option('--html <path>', 'where to write the interactive HTML report')
  .option('--fast', 'skip the browser: HTTP checks only, in seconds')
  .option(
    '--budget <seconds>',
    `total wall-clock budget for the whole audit (default: ${FAST_BUDGET_SECONDS} with --fast, ${DEEP_BUDGET_SECONDS} without)`,
  )
  .option('--quiet', 'write the files without printing the summary')
  .action(async (urlArg: string, opts: { json?: string; out?: string; html?: string; budget?: string; fast?: boolean; quiet?: boolean }) => {
    // Lazy, like `tells`: this verb makes no Temporal connection and no API
    // call, and keeping it out of the eager import graph is what makes that a
    // property rather than a claim. The browser is one level lazier again — the
    // deep tier is loaded by the `loadDeep` thunk below, which `--fast` never
    // passes, so `--fast` never loads Lighthouse.
    const { runAudit, normaliseTarget } = await import('./lib/agent-audit/checks.js');
    const { renderMarkdownSummary } = await import('./lib/agent-audit/render.js');
    const { renderHtmlReport } = await import('./lib/agent-audit/render-html.js');
    const { BlockedTargetError } = await import('./lib/agent-audit/safe-fetch.js');
    const { AUDIT_OUT_DIR } = await import('./config.js');

    // The deep tier renders up to three pages and a browser is slower than a
    // fetch by two orders of magnitude, so the default budget follows the mode
    // rather than making every deep run pass a flag to be usable.
    const budgetSeconds = Number(
      opts.budget ?? (opts.fast ? FAST_BUDGET_SECONDS : DEEP_BUDGET_SECONDS),
    );
    if (!Number.isFinite(budgetSeconds) || budgetSeconds <= 0) {
      fail(`--budget must be a positive number of seconds, got "${opts.budget}".`);
    }

    let origin: string;
    try {
      ({ origin } = normaliseTarget(urlArg));
    } catch {
      fail(`"${urlArg}" is not a URL. Try https://example.com, or just example.com.`);
    }

    // The audit's own date, in Matt's timezone rather than UTC — an evening run
    // must not file itself under tomorrow (repo convention).
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: STEWARD_TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
    const stem = `${new URL(origin).host.replace(/[:.]/g, '-')}-${today}`;
    const jsonPath = path.resolve(opts.json ?? path.join(AUDIT_OUT_DIR, `${stem}.json`));
    const mdPath = path.resolve(opts.out ?? path.join(AUDIT_OUT_DIR, `${stem}.md`));
    const htmlPath = path.resolve(opts.html ?? path.join(AUDIT_OUT_DIR, `${stem}.html`));

    if (!opts.quiet) {
      console.log(
        `\n  auditing ${origin} …${opts.fast ? '' : ' (rendering pages; this takes a few minutes)'}`,
      );
    }

    let audit;
    try {
      audit = await runAudit(urlArg, {
        policy: { totalBudgetMs: budgetSeconds * 1000 },
        ...(opts.fast
          ? { deep: false as const }
          : { loadDeep: () => import('./lib/agent-audit/deep.js') }),
      });
    } catch (err) {
      // A refused target is the guard doing its job, not a crash: say which
      // rule refused it rather than printing a stack trace.
      if (err instanceof BlockedTargetError) fail(`Refused to audit ${err.url}: ${err.reason}`);
      throw err;
    }

    // Three renderings, one result. The JSON is the source of truth and the
    // other two are pure functions of it, written from the same object in the
    // same breath — an artifact that disagrees with its siblings is not a state
    // this verb can reach.
    const summary = renderMarkdownSummary(audit);
    const html = renderHtmlReport(audit);
    await fs.mkdir(path.dirname(jsonPath), { recursive: true });
    await fs.writeFile(jsonPath, `${JSON.stringify(audit, null, 2)}\n`, 'utf8');
    await fs.mkdir(path.dirname(mdPath), { recursive: true });
    await fs.writeFile(mdPath, `${summary}\n`, 'utf8');
    await fs.mkdir(path.dirname(htmlPath), { recursive: true });
    await fs.writeFile(htmlPath, `${html}\n`, 'utf8');

    if (!opts.quiet) {
      console.log('');
      console.log(summary);
    }

    const failed = audit.checks.filter((c) => c.status === 'fail').length;
    const errored = audit.checks.filter((c) => c.status === 'error').length;
    console.log('');
    console.log(`  json:    ${jsonPath}`);
    console.log(`  summary: ${mdPath}`);
    console.log(`  report:  ${htmlPath}`);
    console.log(
      `  ${failed === 0 ? paint('no failures', GREEN) : paint(`${failed} failing check(s)`, RED)}` +
        `${errored > 0 ? `, ${errored} the auditor could not judge` : ''}\n`,
    );
  });

program
  .command('suggest')
  .argument('<collection>', `one of: ${COLLECTIONS.join(', ')}`)
  .argument('<slug>', SLUG_HELP, parseSlug)
  .option('--max <n>', 'how many rewrite suggestions to ask for', '5')
  .description('Worked E-Prime alternatives for one post. No workflow, no worker, no verdict.')
  .action(async (collectionArg: string, slug: string, opts: { max: string }) => {
    const collection = parseCollection(collectionArg);
    const max = Number(opts.max);
    if (!Number.isInteger(max) || max < 1) fail(`--max must be a positive integer, got "${opts.max}"`);

    // Imported lazily, exactly as `score` and `study` do: this verb sits outside
    // the write->publish flow and must not drag the Temporal client in.
    const { eprimeAlternativesPass } = await import('./activities/editorial.js');
    const { runVale } = await import('./activities/vale.js');
    const { selectEprimeFindings } = await import('./lib/eprime.js');
    const { computeDeterministicTells } = await import('./lib/tells.js');
    const { postRelPath, SITE_DIR } = await import('./config.js');
    const fsp = await import('node:fs/promises');
    const nodePath = await import('node:path');

    const file = postRelPath(slug, collection);
    let text: string;
    try {
      text = await fsp.readFile(nodePath.join(SITE_DIR, file), 'utf8');
    } catch {
      fail(`No such post: ${file}`);
    }

    const words = text.replace(/^---[\s\S]*?\n---/, '').split(/\s+/).filter(Boolean).length;
    console.log(`\n  ${BOLD}${collection}/${slug}${RESET}  ·  ${words} words\n`);

    // --- Free, deterministic, no API call ---------------------------------
    // Printed first and unconditionally, because it costs nothing and answers a
    // different question than the suggestions do: not "what should I rewrite"
    // but "where is the machine voice". EM_DASH_DENSITY counts as a voice tell
    // here (see lib/tells.ts) — this author does not use em dashes.
    const tells = computeDeterministicTells(text);
    const byCategory = new Map<string, number[]>();
    for (const t of tells) {
      if (!byCategory.has(t.category)) byCategory.set(t.category, []);
      byCategory.get(t.category)!.push(t.line);
    }
    console.log(`  ${BOLD}DETERMINISTIC TELLS${RESET} ${paint('(free, no API call)', DIM)}`);
    if (byCategory.size === 0) {
      console.log('      None.');
    } else {
      for (const [category, lines] of [...byCategory].sort((a, b) => b[1].length - a[1].length)) {
        const per100 = ((lines.length / Math.max(words, 1)) * 100).toFixed(2);
        console.log(
          `      ${String(lines.length).padStart(3)}  ${per100.padStart(5)}/100w  ${category}` +
            `  ${paint(`lines ${lines.join(', ')}`, DIM)}`,
        );
      }
    }

    // --- Vale, then the one LLM call --------------------------------------
    const vale = await runVale(file);
    const eprimeFindings = selectEprimeFindings([vale]);
    console.log(
      `\n  ${BOLD}E-PRIME${RESET} — Vale found ${eprimeFindings.length} instance${eprimeFindings.length === 1 ? '' : 's'}`,
    );

    // The same skip the workflow makes: nothing to select from, no API call.
    if (eprimeFindings.length === 0) {
      console.log('      Nothing to select from, so no API call was made.\n');
      return;
    }

    const result = await eprimeAlternativesPass({ file, eprimeFindings, maxSuggestions: max });
    const m = (result.metrics ?? {}) as Record<string, number>;

    console.log(
      `      asked for ${m.maxSuggestions}, got ${m.suggestionsReturned}, kept ${result.findings.length}` +
        `  ${paint(`(${result.durationMs}ms)`, DIM)}`,
    );
    const dropped = [
      m.suggestionsCapped ? `${m.suggestionsCapped} over the cap` : '',
      m.rejectedWorseTells ? `${m.rejectedWorseTells} added tells` : '',
      m.rejectedNotFound ? `${m.rejectedNotFound} not found in the file` : '',
      m.rejectedNoOp ? `${m.rejectedNoOp} unchanged` : '',
    ].filter(Boolean);
    if (dropped.length) console.log(`      ${paint(`dropped: ${dropped.join(', ')}`, DIM)}`);
    console.log('');

    for (const f of result.findings) {
      const suggestion = (f.evidence ?? '')
        .replace(/^Suggested rewrite: "/, '')
        .replace(/"\. Advisory only.*$/, '');
      console.log(`  ${BOLD}line ${f.line}${RESET}`);
      console.log(`      ${paint('-', RED)} ${f.excerpt}`);
      console.log(`      ${paint('+', GREEN)} ${suggestion}`);
      console.log(`        ${paint(f.message.replace(/^E-Prime alternative: /, ''), DIM)}`);
      console.log('');
    }

    console.log(`  ${paint('Advisory only. Nothing here is applied; re-run for a different selection.', DIM)}\n`);
  });

program
  .command('score')
  .argument('<collection>', `one of: ${COLLECTIONS.join(', ')}`)
  .argument('<slug>', SLUG_HELP, parseSlug)
  .option('--runs <n>', 'how many times to score the piece', '2')
  .option('--provenance <label>', 'ai | human | mixed — recorded, never inferred', 'unknown')
  .description(
    'Score one piece with the ai-tells rubric (validation study). No workflow, no verdict. ' +
      'Writes to `reviews/_study/`, not `reviews/<collection>/<slug>/` — a scored piece still has ' +
      'no report for `steward report` to print.',
  )
  .action(async (collectionArg: string, slug: string, opts: { runs: string; provenance: string }) => {
    const collection = parseCollection(collectionArg);
    const runs = Number(opts.runs);
    if (!Number.isInteger(runs) || runs < 1) fail(`--runs must be a positive integer, got "${opts.runs}"`);

    const { editorialPass } = await import('./activities/editorial.js');
    const { readPieceMeta, savePiece } = await import('./lib/study.js');
    const { postRelPath } = await import('./config.js');

    const file = postRelPath(slug, collection);
    // Read from the file, not from a previous study record: `draft` is a fact
    // about the post, and taking it from the saved record made it silently
    // always false on a first run.
    const { words, draft } = await readPieceMeta(collection, slug);

    console.log(`\n  scoring ${collection}/${slug} — ${words} words, ${runs} run(s)\n`);

    const collected: import('./lib/study.js').StudyRun[] = [];
    for (let i = 1; i <= runs; i += 1) {
      const result = await editorialPass(file, 'ai-tells');
      const score = result.metrics?.aiLikenessScore as number;
      const tellCounts = result.metrics?.tellCounts as Record<string, number>;
      const dropped = result.metrics?.droppedPatches as number;

      collected.push({
        run: i,
        aiLikenessScore: score,
        tellCounts,
        durationMs: result.durationMs,
        rubricSha256: result.rubric?.sha256 ?? '',
        model: result.rubric?.model ?? '',
        at: new Date().toISOString(),
      });

      const fired = Object.entries(tellCounts)
        .filter(([, n]) => n > 0)
        .map(([c, n]) => `${c}:${n}`)
        .join(' ');
      console.log(`  run ${i}: score ${String(score).padStart(3)}  ${result.findings.length} findings  ${result.durationMs}ms`);
      console.log(`          ${fired || '(no tells fired)'}`);
      // The rubric forbids patches; a non-zero count is a finding about the
      // model, not about the post, and must not pass silently.
      if (dropped > 0) console.log(`          ! ${dropped} patch(es) proposed and dropped (clamp 3)`);
    }

    const saved = await savePiece({
      collection,
      slug,
      provenance: opts.provenance,
      draft,
      words,
      runs: collected,
    });

    const scores = collected.map((r) => r.aiLikenessScore);
    const spread = Math.max(...scores) - Math.min(...scores);
    console.log(`\n  scores: ${scores.join(', ')}   spread: ${spread}${spread > 10 ? '  ← EXCEEDS the +/-10 stability bound' : ''}`);
    console.log(`  ${saved}\n`);
  });

program
  .command('study')
  .description('Aggregate the ai-tells validation study and test it against the pre-registered hypothesis')
  .option(
    '--deterministic',
    'skip the archived LLM study entirely; scan the corpus fresh with the 5 deterministic tells (zero API calls)',
  )
  .action(async (opts: { deterministic?: boolean }) => {
    if (opts.deterministic) {
      // A dedicated early return, not a branch buried in the LLM-study output
      // below: that path imports `lib/llm.js` (for `loadRubric`) purely to
      // print the rubric text, and reads `reviews/_study/*.json`, which is
      // archived LLM output. Neither belongs anywhere near a path whose whole
      // point is "this makes zero API calls" — keeping it a separate function
      // (`scanCorpusDeterministic`, `lib/corpus-scan.ts`) makes that a
      // property of the import graph, not just a comment.
      const { scanCorpusDeterministic, renderCorpusScan } = await import('./lib/corpus-scan.js');
      const rows = await scanCorpusDeterministic();
      if (rows.length === 0) {
        console.log('\n  No writing or changelog content found under src/content/.\n');
        return;
      }
      console.log(renderCorpusScan(rows));
      console.log(`\n  ${rows.length} piece(s) scanned. Zero Anthropic API calls made.\n`);
      return;
    }

    const { loadAll, analysePiece, rankBy, STABILITY_BOUND, buildComparisonRows, renderComparison } =
      await import('./lib/study.js');
    const { TELL_CATEGORIES } = await import('./lib/tells.js');

    const pieces = await loadAll();
    if (pieces.length === 0) {
      console.log('\n  No pieces scored yet. Run `steward score <collection> <slug>`.\n');
      return;
    }

    const rows = pieces.map(analysePiece).sort((a, b) => b.meanScore - a.meanScore);

    console.log('\n  === Per-piece results ===\n');
    console.log('  piece                                 coll       prov   words  run1  run2  spread  mean  stable');
    for (const r of rows) {
      const [r1, r2] = [r.scores[0], r.scores[1]];
      console.log(
        `  ${r.piece.slug.slice(0, 35).padEnd(35)}  ${r.piece.collection.padEnd(9)}  ${r.piece.provenance.padEnd(5)}  ` +
          `${String(r.piece.words).padStart(5)}  ${String(r1 ?? '—').padStart(4)}  ${String(r2 ?? '—').padStart(4)}  ` +
          `${String(r.spread).padStart(6)}  ${String(r.meanScore).padStart(4)}  ${r.stable ? 'yes' : 'NO'}`,
      );
    }

    console.log('\n  === Per-category totals (mean findings per run) ===\n');
    console.log(`  ${'piece'.padEnd(35)}  ${TELL_CATEGORIES.map((c) => c.slice(0, 8).padStart(8)).join(' ')}`);
    for (const r of rows) {
      console.log(
        `  ${r.piece.slug.slice(0, 35).padEnd(35)}  ` +
          TELL_CATEGORIES.map((c) => r.meanTellCounts[c].toFixed(1).padStart(8)).join(' '),
      );
    }

    // --- The pre-registered hypothesis ------------------------------------
    console.log('\n  === Against the pre-registered hypothesis ===\n');

    const unstable = rows.filter((r) => !r.stable);
    console.log(`  (a) STABILITY — both runs within +/-${STABILITY_BOUND}:`);
    console.log(`      ${rows.length - unstable.length} of ${rows.length} pieces stable.` +
      (unstable.length ? `  UNSTABLE: ${unstable.map((r) => r.piece.slug).join(', ')}` : '  (a) HOLDS.'));

    // (a') binding: unstable pieces are not rankable.
    const rankable = rows.filter((r) => r.stable);
    if (unstable.length) {
      console.log(`      (a') binding: ${unstable.length} piece(s) reported UNINTERPRETABLE and excluded from (b)/(c).`);
    }

    const humans = rankable.filter((r) => r.piece.provenance === 'human');
    const changelogs = rankable.filter((r) => r.piece.collection === 'changelog');

    const report = (label: string, score: (r: (typeof rankable)[number]) => number) => {
      const ranks = rankBy(rankable, score);
      console.log(`\n  ${label}`);
      for (const h of humans) {
        const below = changelogs.filter((c) => score(c) > score(h)).length;
        const verdict = below > changelogs.length / 2 ? 'HOLDS' : 'FAILS';
        console.log(
          `      "${h.piece.slug}" ranks ${ranks.get(h)} of ${rankable.length}; ` +
            `${below} of ${changelogs.length} changelog entries score HIGHER -> ${verdict}`,
        );
      }
      if (humans.length === 0) console.log('      no piece labelled provenance=human — cannot evaluate.');
    };

    report('(b) SEPARATION — composite aiLikenessScore:', (r) => r.meanScore);
    report('(c) PROVENANCE NOT GENRE — voice-driven tells per 100 words only:', (r) => r.density.voiceTellsPer100 ?? 0);

    console.log('\n  Reminder: (b) rests on n=1 human-edited piece. Directional, not inferential.');
    console.log('  Raw counts are never compared across collections; ranks and per-100w densities only.');

    // --- The readable comparison -------------------------------------------
    // Answers a different, narrower question than (a)/(b)/(c) above: does any
    // SINGLE tell category separate the provenance groups, visible by eye,
    // without collapsing everything into one composite score. Built entirely
    // from the already-archived StudyPiece records above — no LLM call.
    console.log(renderComparison(buildComparisonRows(pieces)));
    console.log(
      '\n  Note: findings are stored as per-category COUNTS only, not per-finding text or line',
    );
    console.log(
      '  numbers — this table cannot show whether a tell fired on the AI-drafted or the human-edited',
    );
    console.log(
      '  part of a mixed-provenance piece. Answering that needs `steward score` re-run with the',
    );
    console.log('  findings inspected directly (a fresh, disclosed API call), not this archive.\n');

    // --- The lever: the actual rubric sent to the model ---------------------
    const { loadRubric } = await import('./lib/llm.js');
    const rubric = await loadRubric('ai-tells');
    console.log(paint('  === RUBRIC — src/rubrics/ai-tells.md (the actual instructions sent to the LLM) ===', DIM));
    console.log(`  path: ${rubric.path}`);
    console.log(`  sha256: ${rubric.sha256}`);
    console.log(
      '  Versioned + hash-tracked (design rule 6): every archived run records this hash, so a verdict',
    );
    console.log('  can always be traced to the exact text that produced it. UNVALIDATED — spec §9.2: the');
    console.log('  composite score is substantially a length measurement (r = 0.813 vs word count).\n');
    console.log(rubric.content.split('\n').map((l) => `  ${l}`).join('\n'));
    console.log('');
  });

program
  .command('dict-add')
  .argument('<word>')
  .description("Add a word to Steward's project dictionary (kept sorted, deduplicated)")
  .action(async (word: string) => {
    const { addWord } = await import('./lib/dictionary.js');
    const result = await addWord(word);
    console.log('');
    console.log(
      result.added
        ? `  Added "${result.word}" to Steward's dictionary.`
        : `  "${result.word}" is already in the dictionary — nothing to do.`,
    );
    console.log(`  ${result.configPath}`);
    console.log('');
  });

program
  .command('approve')
  .argument('<slug>', SLUG_HELP, parseSlug)
  .option('--force', 'approve despite blocking findings')
  .description('Approve the review')
  .action(async (slug: string, opts: { force?: boolean }) => {
    const c = await client();
    const handle = c.workflow.getHandle(workflowIdFor(slug));
    // The phase gate is resolved HERE, by the caller, and travels in the signal
    // payload — the same pattern as `skipBuildAudit` in the input, and for the
    // same reason: the decision ends up in history, so a replay reproduces what
    // was actually decided rather than what the flag happens to say today. See
    // the `approve` signal's own docblock for why this one rides on the signal
    // rather than the input.
    await handle.signal(approveSignal, opts.force === true, ENABLE_PUBLISH_LEG);
    console.log(`  approve signal sent${opts.force ? ' (--force)' : ''}`);
    if (!ENABLE_PUBLISH_LEG) {
      console.log('  (publish leg disabled — the decision is recorded and the review completes)');
    }

    const state = await pollUntil(
      c,
      slug,
      (s) => TERMINAL.includes(s.state) || s.staleReason !== undefined,
      1000,
      // The publish leg's verification loop sleeps 90s between attempts and may
      // legitimately run for ~15 minutes before parking, so the approve poll
      // cannot use the two-minute budget that sufficed when approve was a
      // record-and-complete.
      ENABLE_PUBLISH_LEG ? 20 * 60 * 1000 : 2 * 60 * 1000,
    );
    await render(c, slug, state);
    // The publish is verified against production, and the author's own checkout
    // is the one thing the flow deliberately never touched (design rule 3). This
    // is the moment that gap is real and actionable, so it is the moment the
    // command gets named — not a warning at review time about something that has
    // not happened yet.
    if (state.state === 'published') {
      console.log(`  Next: \`steward cleanup ${slug}\` to remove the local draft twin and`);
      console.log(`  fast-forward your checkout. It refuses rather than guesses.\n`);
    }
    if (!TERMINAL.includes(state.state)) process.exitCode = 1;
    await c.connection.close();
  });

program
  .command('reject')
  .argument('<slug>', SLUG_HELP, parseSlug)
  .requiredOption('--reason <text>', 'why the post was rejected')
  .description('Reject the review')
  .action(async (slug: string, opts: { reason: string }) => {
    const c = await client();
    const handle = c.workflow.getHandle(workflowIdFor(slug));
    await handle.signal(rejectSignal, opts.reason);
    console.log('  reject signal sent');
    const state = await pollUntil(c, slug, (s) => TERMINAL.includes(s.state), 1000, 60 * 1000);
    await render(c, slug, state);
    await c.connection.close();
  });

program
  .command('apply')
  .argument('<slug>', SLUG_HELP, parseSlug)
  .requiredOption('--patches <ids>', 'comma-separated patch IDs, e.g. patch-1,patch-3')
  .description('Apply selected patches to the post in the primary checkout')
  .action(async (slug: string, opts: { patches: string }) => {
    const ids = opts.patches
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (ids.length === 0) fail('No patch IDs given. Example: --patches patch-1,patch-3');

    const c = await client();

    // Refuse before signalling, and say why.
    //
    // The workflow already discards decisions in audit mode, so nothing would be
    // applied either way — but "signal sent" followed by silence is a terrible
    // way to learn that. An audit's patches are suggestions about content that
    // is already live; acting on them is a git operation the human performs,
    // not something Steward does behind an approve.
    const auditedReport = await findAuditedReport(c, slug);
    if (auditedReport) {
      fail(
        `"${auditedReport.collection}/${slug}" was reviewed in audit mode, so \`apply\` is refused.\n` +
          `  Audit findings are advisory: the content is already published, and editing it goes\n` +
          `  through your normal git flow. The proposed patches are in the report:\n` +
          `  ${auditedReport.reportPath ?? '(see agents/steward/reviews/)'}`,
      );
    }

    const handle = c.workflow.getHandle(workflowIdFor(slug));
    await handle.signal(applyPatchesSignal, ids);
    console.log(`  applyPatches signal sent (${ids.join(', ')})`);

    // The apply lands in one of two terminal-for-this-signal states: `stale` on
    // success, or back to `awaiting_verdict` with a staleReason if the patch
    // refused to apply. Both set staleReason, so wait for either.
    const state = await pollUntil(
      c,
      slug,
      (s) => s.state === 'stale' || s.staleReason !== undefined,
      1000,
      2 * 60 * 1000,
    );
    await render(c, slug, state);

    if (state.state === 'stale') {
      console.log(`  Next: run \`steward rereview ${slug}\` to re-check the edited file.\n`);
    } else {
      process.exitCode = 1;
    }
    await c.connection.close();
  });

/**
 * Post-publish reconciliation, and the only CLI verb that touches the author's
 * own checkout.
 *
 * Deliberately a verb the human types rather than a step inside the publish
 * workflow: the workflow finishes when production is verified, which may be
 * hours after the approve, and by then the checkout could be on any branch
 * mid-anything. Design rule 3 keeps Steward out of the primary checkout for
 * exactly that reason — so reconciliation is offered, guarded, and invoked, not
 * performed behind the author's back.
 *
 * No Temporal client: the archived report is the only input, and the workflow is
 * usually long gone by the time this runs.
 */
program
  .command('cleanup')
  .argument('<slug>', SLUG_HELP, parseSlug)
  .option('--collection <name>', `one of: ${COLLECTIONS.join(', ')}`, 'writing')
  .description("Delete the published post's local draft twin and fast-forward the checkout")
  .action(async (slug: string, opts: { collection: string }) => {
    const collection = parseCollection(opts.collection);
    const report = await readLatestReport(collection, slug);
    if (!report) {
      fail(
        `No archived review for "${collection}/${slug}", so there is no record of what was ` +
          `published or which bytes were reviewed. Cleanup needs both to be safe.`,
      );
    }
    if (!report.publish.prUrl) {
      fail(
        `The latest review of "${collection}/${slug}" never reached the publish leg — no PR was ` +
          `opened, so nothing has been published and there is no twin to reconcile.`,
      );
    }

    const result = await cleanupPublishedTwin({
      repoDir: SITE_DIR,
      relPath: postRelPath(slug, collection),
      slug,
      reviewedSha256: report.contentSha256,
    });

    console.log('');
    if (!result.ok) {
      const { guard, why, commands } = result.refusal;
      console.log(`  ${paint(`Refused (${guard} guard) — nothing was changed.`, RED)}`);
      console.log('');
      console.log(`  ${why}`);
      console.log('');
      console.log('  Do it by hand instead:');
      console.log('');
      for (const command of commands) console.log(`      ${command}`);
      console.log('');
      process.exitCode = 1;
      return;
    }

    console.log(`  ${paint('Reconciled.', GREEN)}`);
    console.log('');
    console.log(
      result.deleted
        ? `      removed the local draft twin: ${postRelPath(slug, collection)}`
        : `      no local twin to remove — already reconciled`,
    );
    for (const companion of result.companionsDeleted) {
      console.log(`      removed the local twin that travelled with it: ${companion}`);
    }
    for (const companion of result.companionsRestored) {
      console.log(`      dropped the local edit origin already carries: ${companion}`);
    }
    console.log(
      result.pulled
        ? `      fast-forwarded ${result.base}: ${result.from.slice(0, 8)} → ${result.to.slice(0, 8)}`
        : `      ${result.base} was already at origin's tip (${result.to.slice(0, 8)})`,
    );

    // The checkout has just caught up with the merge, so the post file now says
    // `draft: false` and its held review has become publishable. This is the one
    // moment in the routine where that is reliably true, which is why promotion
    // rides here rather than anywhere in the workflow.
    const { promoted } = await promoteReviews();
    for (const p of promoted) {
      console.log(`      promoted the held review into the dataset: ${p.to}/`);
    }
    console.log('');
  });

/**
 * `steward promote-reviews` — the same move, on demand.
 *
 * `cleanup` covers the normal path, but it is a per-slug verb with three guards
 * and a human can reasonably skip it (a draft that was committed rather than
 * left untracked has no twin to reconcile). Without a standalone verb, a review
 * held for a post that shipped months ago would stay held forever with nothing
 * to say so.
 */
program
  .command('promote-reviews')
  .description('Move held reviews of now-published posts into the committed dataset')
  .action(async () => {
    const { promoted, held } = await promoteReviews();
    console.log('');
    if (promoted.length === 0) {
      console.log('  Nothing to promote.');
    } else {
      console.log(`  ${paint(`Promoted ${promoted.length}.`, GREEN)}`);
      console.log('');
      for (const p of promoted) {
        console.log(`      ${p.collection}/${p.slug} → ${p.to}/ (${p.files.length} files)`);
      }
    }
    if (held.length > 0) {
      console.log('');
      console.log('  Still held:');
      console.log('');
      for (const h of held) console.log(`      ${h.collection}/${h.slug} — ${h.reason}`);
    }
    console.log('');
  });

program
  .command('rereview')
  .argument('<slug>', SLUG_HELP, parseSlug)
  .description('Re-run the checks against the current file and render the new report')
  .action(async (slug: string) => {
    const c = await client();
    const handle = c.workflow.getHandle(workflowIdFor(slug));
    await handle.signal(rereviewSignal);
    console.log('  rereview signal sent');

    // The fan-out passes through `running`; wait for it to start before waiting
    // for it to finish, otherwise a fast query can catch the pre-signal
    // `awaiting_verdict` and return the *old* report as if it were the new one.
    await pollUntil(c, slug, (s) => s.state === 'running', 250, 60 * 1000).catch(() => undefined);
    const state = await pollUntil(c, slug, (s) => s.state !== 'running');
    await render(c, slug, state);
    await c.connection.close();
  });

/**
 * `steward up` starts a worker from whatever `node_modules` holds, so it checks
 * the install against `package-lock.json` first. `steward update` makes the same
 * check after its pull (`lib/steward-update.ts`). Neither installs: the CLI runs
 * under tsx, whose `esbuild.exe` child locks a file `npm ci` must delete. A stale
 * install exits with `REINSTALL_EXIT_CODE`, and the shim (`scripts/steward.mjs`)
 * runs `npm ci` and re-runs the verb. When the shim just did, a still-stale
 * install refuses with the reason. The worker's startup guard is the backstop.
 */
async function requireFreshInstall(): Promise<void> {
  const { readInstallStaleReason } = await import('./lib/install-state.js');
  const { REPO_ROOT } = await import('./config.js');
  const reason = readInstallStaleReason(REPO_ROOT);
  if (!reason) return;
  if (installedByShim()) {
    fail(`${reason}, and npm ci has just run. Run \`npm ci\` at the repository root and read its output.`);
  }
  exitForReinstall(reason);
}

/** True on the run the shim started right after its own `npm ci`. */
function installedByShim(): boolean {
  return process.env[INSTALLED_BY_SHIM_ENV] === '1';
}

/** Prints why, then exits for the shim to run `npm ci` and re-run this verb. */
function exitForReinstall(reason: string): never {
  console.log(`\n  ${reason}: handing off to the shim for npm ci`);
  process.exit(REINSTALL_EXIT_CODE);
}

/**
 * Starts the stack and stays up until Ctrl+C or a child dies. The body of `up`,
 * a function so `update` can name the same behaviour without copying it.
 */
async function serveStack(): Promise<void> {
  const { startStack, printReadyBanner, teardownStack } = await import('./lib/stack.js');
  const stack = await startStack();
  printReadyBanner(stack);

  let tearingDown = false;
  const onSignal = () => {
    if (tearingDown) return;
    tearingDown = true;
    teardownStack(stack);
    process.exit(0);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  // Either child dying on its own takes the other down with it — a lone
  // worker with no server, or a server with no worker polling it, is not a
  // stack worth staying up for.
  stack.server?.once('exit', (code) => {
    if (tearingDown) return;
    tearingDown = true;
    console.error(`\n  server exited unexpectedly (code ${code})`);
    teardownStack(stack);
    process.exitCode = 1;
  });
  stack.worker.once('exit', (code) => {
    if (tearingDown) return;
    tearingDown = true;
    console.error(`\n  worker exited unexpectedly (code ${code})`);
    teardownStack(stack);
    process.exitCode = 1;
  });
}

program
  .command('up')
  .description(
    'Start the worker, plus the Temporal dev server when Steward is pointed at it, ' +
      'health-gated, one foreground terminal',
  )
  .action(async () => {
    const { readOnlyKeyRefusal } = await import('./lib/read-only-key-guard.js');
    const refusal = readOnlyKeyRefusal();
    if (refusal) fail(refusal);
    await requireFreshInstall();
    await serveStack();
  });

program
  .command('update')
  .description(
    'Pull master in the main checkout and restart the worker, refusing while a steward-heavy activity ' +
      'is running (--force overrides)',
  )
  .option('--force', 'restart even while a running workflow holds a steward-heavy activity')
  .action(async (opts: { force?: boolean }) => {
    const { readOnlyKeyRefusal } = await import('./lib/read-only-key-guard.js');
    const refusal = readOnlyKeyRefusal();
    if (refusal) fail(refusal);

    // Every module the update uses loads **before** the pull. A lazy import after
    // it would mix the old code already running with the new files on disk.
    const { prepareUpdate, UpdateRefused } = await import('./lib/steward-update.js');
    const { waitUntilNoOrphans, killOrphans } = await import('./lib/stack.js');
    const { run, killTree, tsxCommand } = await import('./lib/proc.js');
    const { REPO_ROOT, STEWARD_DIR } = await import('./config.js');
    const { readInstallStaleReason } = await import('./lib/install-state.js');
    const { spawn } = await import('node:child_process');

    const runGit = (args: string[]) => run('git', args, { cwd: REPO_ROOT });

    let result: Awaited<ReturnType<typeof prepareUpdate>>;
    try {
      result = await prepareUpdate(
        { force: Boolean(opts.force) },
        {
          git: runGit,
          connect: async () => {
            const connection = await Connection.connect(temporalConnectionOptions());
            return { client: new Client({ connection, namespace: NAMESPACE }), close: () => connection.close() };
          },
          killOrphans: async () => {
            const killed = await killOrphans();
            if (killed > 0) await waitUntilNoOrphans();
            return killed;
          },
          installedByShim: installedByShim(),
          installStaleReason: async () => readInstallStaleReason(REPO_ROOT),
          log: (line) => console.log(`  ${line}`),
        },
      );
    } catch (err) {
      if (err instanceof UpdateRefused) fail(err.message);
      throw err;
    }

    // The pull and the stop are done. The shim installs and re-runs this verb,
    // which finds nothing left to pull or stop and goes on to start the stack.
    if (result.reinstallReason) exitForReinstall(result.reinstallReason);

    const head = await runGit(['log', '-1', '--format=%h %s']);
    console.log(`\n  steward now runs ${head.stdout.trim()}\n`);

    // A fresh process starts the stack, so it runs the code that was just pulled.
    // This one stays as its parent and leaves Ctrl+C to the child, which shares
    // the console and tears the stack down itself.
    const { binary, args } = tsxCommand('src/cli.ts');
    const child = spawn(binary, [...args, 'up'], {
      cwd: STEWARD_DIR,
      stdio: 'inherit',
      windowsHide: true,
      shell: false,
    });
    process.on('SIGINT', () => {});
    process.on('SIGTERM', () => killTree(child.pid));
    child.once('exit', (code) => process.exit(code ?? 1));
  });

program
  .command('down')
  .description('Force-clean any stray steward worker/server processes and free 7233/8233')
  .action(async () => {
    const { killOrphans } = await import('./lib/stack.js');
    const n = await killOrphans();
    console.log(n === 0 ? '\n  Nothing to clean up.\n' : `\n  Killed ${n} process tree(s).\n`);
  });

program
  .command('docs')
  .description('Re-render the operator docs viewer at steward/docs.html and print its path')
  .action(async () => {
    // Lazy: the markdown parser is only ever needed by this verb.
    const { generateDocsViewer, DocsUnitError, docsExitCode } = await import('./lib/docs-viewer.js');
    try {
      const result = await generateDocsViewer();
      const { outPath, units, groups, warnings, unlisted } = result;
      console.log('');
      console.log(`  ${BOLD}${units.length} units${RESET} in ${groups.length} groups`);
      for (const warning of warnings) console.log(`  ${paint(warning, DIM)}`);
      console.log(`  ${outPath}`);
      console.log(`  ${paint('Open it in a browser; it needs no server and no connection.', DIM)}`);
      console.log('');
      // The viewer is written and the names are printed above. The exit code tells a caller (a
      // hook, a session) that the index is out of date, which a warning line alone does not.
      if (unlisted.length > 0) {
        console.error(`  Not in the README index: ${unlisted.join(', ')}. Add each page to steward/docs/README.md.`);
        console.error('');
      }
      process.exitCode = docsExitCode(result);
    } catch (err) {
      // A unit that will not parse is the operator's own typo, and the exit code
      // is what a caller (or a future pre-commit hook) reads.
      if (err instanceof DocsUnitError) fail(err.message);
      throw err;
    }
  });

program
  .command('scorecard')
  .option('--dry-run', 'audit and archive only — never opens or updates a PR (spec §4.2 step 4)')
  .option('--urls <csv>', 'comma-separated URL override; skips the live sitemap fetch')
  .option('--max-age-days <n>', 'staleness threshold for the publish gate', String(SCORECARD_MAX_AGE_DAYS_DEFAULT))
  .option('--date <yyyy-mm-dd>', 'pin the run\'s date instead of using today in STEWARD_TIMEZONE — for backfilling a run to when the audit actually happened')
  .option('--allow-shrink', 'accept an audit set smaller than the previous published run — for when pages were genuinely unpublished')
  .option(
    '--note <text>',
    "run commentary, placed ahead of the machine draft in the run-log entry and the PR body. Must read correctly forever — no \"currently\", \"latest\", \"now\", \"today\"",
  )
  .description('Audit the live site (scorecard-audit-spec.md) and open a PR on change or staleness')
  .action(async (opts: { dryRun?: boolean; urls?: string; maxAgeDays: string; date?: string; allowShrink?: boolean; note?: string }) => {
    const maxAgeDays = Number(opts.maxAgeDays);
    if (!Number.isFinite(maxAgeDays) || maxAgeDays <= 0) {
      fail(`--max-age-days must be a positive number, got "${opts.maxAgeDays}"`);
    }
    if (opts.date && !/^\d{4}-\d{2}-\d{2}$/.test(opts.date)) {
      fail(`--date must be YYYY-MM-DD, got "${opts.date}"`);
    }
    // Checked here, before the workflow starts, rather than only in
    // `publishScorecardRun`. The activity's `assertTimelessCommentary` is a hard
    // block and stays the backstop, but reaching it costs a full ~12-minute
    // audit first — for a typo the operator can fix in seconds.
    const note = opts.note?.trim();
    if (opts.note !== undefined && !note) {
      fail('--note needs some text.');
    }
    if (note) {
      const check = validateCommentary(note);
      if (!check.ok) {
        fail(
          `--note reads as present-relative, not timeless (found: ${check.matches.join(', ')}). ` +
            'A run-log entry is read years later, so it has to state what this run measured rather ' +
            'than where it sits in the list.',
        );
      }
    }
    const urls = opts.urls
      ? opts.urls.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;

    const c = await client();
    // Timestamped, not slug-keyed: unlike a review, a scorecard run has no
    // natural single-instance identity to collide on, and each run is its own
    // execution rather than something resumed via signal.
    const workflowId = `steward-scorecard-${new Date().toISOString().replace(/[:.]/g, '-')}`;

    console.log(`\n  starting scorecard audit${opts.dryRun ? ' (dry run — will not publish)' : ''}...`);
    if (urls) console.log(`  URL override: ${urls.join(', ')}`);
    if (opts.allowShrink) console.log('  --allow-shrink: a smaller audit set than the last published run is accepted');
    if (note) console.log(`  note: ${note}`);
    console.log('');

    const result = await c.workflow.execute(scorecardAuditWorkflow, {
      workflowId,
      // The audit queue, not the light one, since 2026-08-14: the scorecard's
      // activities have no local dependency left, so a manual run is served by
      // whichever worker is up — the local worker, which registers all three
      // queues, or the hosted one.
      taskQueue: QUEUE_AUDIT,
      // Decisions resolved HERE, by the CLI, and frozen into the workflow
      // input (design rule 3) — the sitemap URL, publish mode, and staleness
      // threshold are never re-read from config once the workflow starts.
      args: [
        {
          urls,
          sitemapUrl: SITEMAP_URL,
          publishMode: opts.dryRun ? ('dry-run' as const) : ('pr' as const),
          maxAgeDays,
          triggeredBy: 'manual' as const,
          timeZone: STEWARD_TIMEZONE,
          date: opts.date,
          allowShrink: opts.allowShrink === true,
          note,
        },
      ],
    });

    console.log(`  decision: ${result.decision}`);
    console.log(`  reason:   ${result.reason}`);
    if (result.prUrl) console.log(`  PR:       ${result.prUrl}`);
    if (result.mergeSha) console.log(`  merged:   ${result.mergeSha}`);
    if (result.mergeRefusal) console.log(`  not merged: ${result.mergeRefusal}`);
    console.log(`  pages audited: ${result.perPage.length}\n`);
    for (const m of result.record.metrics) {
      console.log(`  ${m.name.padEnd(20)} ${`${m.value}/${m.maximum}`.padEnd(10)} ${m.status}`);
    }
    const budget = result.record.readingBudget;
    if (budget) {
      console.log('');
      console.log(
        `  reading budget, lowest content share of the first 8,000 characters across ${budget.pages} page(s):`,
      );
      console.log(`    text      ${String(budget.text.lowest).padStart(3)}%  ${budget.text.url}`);
      if (budget.markdown) {
        console.log(`    markdown  ${String(budget.markdown.lowest).padStart(3)}%  ${budget.markdown.url}`);
      }
    }
    console.log('');
    await c.connection.close();
  });

program
  .command('scorecard-history')
  .option('--limit <n>', 'how many runs to show, newest first', '20')
  .description('Pretty-print the Scorecard run-log from disk — no live workflow needed')
  .action(async (opts: { limit: string }) => {
    const limit = Number(opts.limit);
    const runsPath = path.join(SITE_DIR, SCORECARD_RUNS_PATH);

    let runs: ScorecardRunRecord[];
    try {
      runs = JSON.parse(await fs.readFile(runsPath, 'utf8'));
    } catch (err) {
      fail(`Could not read ${runsPath}: ${String(err)}`);
    }

    const shown = runs.slice(0, Number.isFinite(limit) && limit > 0 ? limit : 20);
    console.log('');
    for (const run of shown) {
      const passing = run.metrics.filter((m) => m.status === 'Pass').length;
      console.log(
        `  ${run.id.padEnd(28)} ${run.iso}  ${passing}/${run.metrics.length} passing  ${run.entry}`,
      );
    }
    console.log(`\n  showing ${shown.length} of ${runs.length} run(s) total.\n`);
  });

program
  .command('scorecard-schedule')
  .argument('<action>', `one of: ${SCORECARD_SCHEDULE_ACTIONS.join(' | ')}`)
  .option(
    '--at <hh:mm>',
    `create only — daily firing time, local to ${STEWARD_TIMEZONE}`,
    SCORECARD_SCHEDULE_DEFAULT_AT,
  )
  .option('--dry-run', 'create only — scheduled runs audit and archive but never open a PR')
  .option(
    '--max-age-days <n>',
    'create only — staleness threshold every scheduled run carries',
    String(SCORECARD_MAX_AGE_DAYS_DEFAULT),
  )
  .option('--note <text>', 'pause/unpause only — note recorded on the schedule')
  .description('Manage the daily Scorecard audit Schedule (scorecard-audit-spec.md §7)')
  .action(
    async (
      actionArg: string,
      opts: { at: string; dryRun?: boolean; maxAgeDays: string; note?: string },
      command: Command,
    ) => {
      if (!isScorecardScheduleAction(actionArg)) {
        fail(`Unknown action "${actionArg}". Expected one of: ${SCORECARD_SCHEDULE_ACTIONS.join(', ')}.`);
      }

      // Options that only `create` reads are refused rather than ignored on the
      // other four verbs: `--at 09:00` typed against `unpause` looks like it
      // rescheduled something, and silently doing nothing is how an operator
      // ends up believing a schedule fires at an hour it does not.
      const given = (name: string) => command.getOptionValueSource(name) === 'cli';
      // Commander keys options camelCase; an operator types the long flag. The
      // message has to name the flag they typed, or following it verbatim gets
      // them "unknown option --dryRun".
      const flag = (name: string) =>
        command.options.find((o) => o.attributeName() === name)?.long ?? `--${name}`;
      const createOnly = (['at', 'dryRun', 'maxAgeDays'] as const).filter(given);
      if (actionArg !== 'create' && createOnly.length > 0) {
        fail(`${flag(createOnly[0])} applies to \`create\` only, and \`${actionArg}\` would ignore it.`);
      }
      if (actionArg !== 'pause' && actionArg !== 'unpause' && given('note')) {
        fail('--note applies to `pause` and `unpause` only.');
      }

      let options: ScheduleOptions | undefined;
      if (actionArg === 'create') {
        const maxAgeDays = Number(opts.maxAgeDays);
        if (!Number.isFinite(maxAgeDays) || maxAgeDays <= 0) {
          fail(`--max-age-days must be a positive number, got "${opts.maxAgeDays}"`);
        }
        let at: TimeOfDay;
        try {
          at = parseTimeOfDay(opts.at);
        } catch (err) {
          fail(err instanceof Error ? err.message : String(err));
        }
        options = buildScorecardScheduleOptions({
          at,
          timeZone: STEWARD_TIMEZONE,
          // The queue the hosted worker polls. A Schedule in Cloud fires whether
          // or not the PC is on, so its action has to land somewhere a
          // container can claim it — see `scorecard-schedule.ts`.
          taskQueue: QUEUE_AUDIT,
          // Resolved HERE and frozen into the Schedule's action, exactly as the
          // manual verb resolves them into the workflow input (design rule 3) —
          // a scheduled run must not pick up a config change made months after
          // the schedule was created.
          input: {
            sitemapUrl: SITEMAP_URL,
            publishMode: opts.dryRun ? ('dry-run' as const) : ('pr' as const),
            maxAgeDays,
            triggeredBy: 'schedule' as const,
            timeZone: STEWARD_TIMEZONE,
          },
        });
      }

      const c = await client();
      try {
        const outcome = await runScorecardScheduleAction(actionArg, {
          schedule: c.schedule,
          options,
          note: opts.note,
          timeZone: STEWARD_TIMEZONE,
        });
        console.log('');
        console.log(`  ${outcome.scheduleId}`);
        for (const line of outcome.lines) console.log(`  ${line}`);
        console.log('');
      } finally {
        await c.connection.close();
      }
    },
  );

// ---------------------------------------------------------------------------
// steward finding: the findings gate (findings-loop design, decisions 16 to 19)
// ---------------------------------------------------------------------------

/** A `--pr` value: a GitHub pull request URL, refused before anything connects. */
function parsePrOption(value: string): string {
  if (!parsePrUrl(value)) fail(`--pr ${value} is not a GitHub pull request URL.`);
  return value;
}

function parseRootOption(value: string): string {
  try {
    return parseScratchRoot(value);
  } catch (err) {
    if (err instanceof VerifyRefused) fail(err.message);
    throw err;
  }
}

function parseFindingSlug(label: string) {
  return (value: string): string => {
    if (!isFindingSlug(value)) {
      fail(`Invalid ${label} "${value}". Lower case letters, digits and hyphens only.`);
    }
    return value;
  };
}

const KEY_HELP = 'finding key, short (MP-187) or full';

/**
 * Commander coercion for every `<key>`: refuses what is neither form, so a key
 * that could traverse never reaches a read. {@link fullKey} resolves the rest.
 */
function parseKeyArgument(value: string): string {
  const parsed = parseFindingKey(value);
  if (!parsed) {
    fail(`Invalid key "${value}". Give a short key (MP-187) or a full one: lower case letters, digits and hyphens only.`);
  }
  return parsed!.form === 'short' ? parsed!.keyShort : parsed!.key;
}

/** The full key a verb acts on, from either form typed (src/lib/finding-key.ts). */
async function fullKey(site: string, key: string): Promise<string> {
  return (await resolveFindingKey({ repo: ARGUS_REPO, site, key })).key;
}

/**
 * The verbs' side of {@link sendVerdict}: the same Update the console sends,
 * printed as the verbs always printed it.
 */
async function sendFindingVerdict(site: string, key: string, status: FindingVerdict['status'], reason: string) {
  const c = await client();
  try {
    let result: FindingVerdictResult;
    try {
      result = await sendVerdict(
        { site, key, status, reason },
        { client: c },
      );
    } catch (err) {
      if (err instanceof FindingVerdictError) {
        await c.connection.close();
        fail(err.message);
      }
      throw err;
    }
    console.log(`\n  ${result.workflowId}`);
    console.log(`  verdict: ${result.recorded.status} (source ${result.recorded.source})`);
    if (!result.first) {
      console.log(`  An earlier ${result.recorded.status} verdict (${result.recorded.at}) already stood, so this one wrote nothing.`);
    }
    console.log(`  commit: ${result.commitSha ?? 'none (the file already carried this verdict)'}`);
    if (result.nextStepError) {
      console.log(
        `  auto_fix unread (${describeCliError(result.nextStepError)}): \`steward finding status ${key}\` shows the next step.`,
      );
    }
    if (result.nextStep) console.log(`  ${result.nextStep}`);
    console.log(`  ${result.webUrl}\n`);
  } finally {
    await c.connection.close();
  }
}

/**
 * A site's fix dispatcher state, or null when none runs or it does not answer:
 * the status line then says so rather than failing the command.
 */
async function readDispatchState(c: Client, site: string): Promise<DispatchState | null> {
  try {
    return await c.workflow.getHandle(dispatchWorkflowId(site)).query(dispatchStateQuery);
  } catch {
    return null;
  }
}

/**
 * How a finding run's execution stands, from the server and not the state
 * query: the query answers for a closed run too, so the gate's `done` never
 * said whether the run was still waiting. A closed run's result (completed) or
 * failure message (cancelled, failed, terminated, timed out) comes from
 * `result()`, which returns at once for a closed run.
 */
async function readRunEnd(handle: WorkflowHandle): Promise<{ end: RunEnd; description: Awaited<ReturnType<WorkflowHandle['describe']>> }> {
  const description = await handle.describe();
  const end: RunEnd = { status: description.status.name, closeTime: description.closeTime };
  if (!runStateLines(end).closed) return { end, description };
  try {
    end.result = (await handle.result()) as FindingWorkflowResult;
  } catch (err) {
    if (!(err instanceof WorkflowFailedError)) throw err;
    end.failure = describeCliError(err);
  }
  return { end, description };
}

const finding = program
  .command('finding')
  .description('The findings gate: list, inspect and decide Argus findings (steward/docs/record-a-finding-verdict.md)');

finding
  .command('list')
  .option('--site <site>', 'only this site', parseFindingSlug('site'))
  .description('Open finding workflows, one per line: ID and since when')
  .action(async (opts: { site?: string }) => {
    const c = await client();
    try {
      const rows: WorkflowExecutionInfo[] = [];
      for await (const info of c.workflow.list({
        query: "WorkflowType='findingWorkflow' AND ExecutionStatus='Running'",
      })) {
        if (opts.site && !info.workflowId.startsWith(`finding/${opts.site}/`)) continue;
        rows.push(info);
      }
      rows.sort((a, b) => a.startTime.getTime() - b.startTime.getTime());
      // One dispatcher query per site, not a state query per run: a waiting
      // run is a waiter in its site's dispatcher.
      const dispatchers = new Map<string, DispatchState | null>();
      for (const row of rows) {
        const site = row.workflowId.split('/')[1];
        if (!site || dispatchers.has(site)) continue;
        dispatchers.set(site, await readDispatchState(c, site));
      }
      console.log('');
      if (rows.length === 0) console.log('  No open finding workflows.');
      for (const row of rows) {
        const since = new Intl.DateTimeFormat('en-CA', {
          timeZone: STEWARD_TIMEZONE,
          dateStyle: 'short',
          timeStyle: 'short',
          hour12: false,
        }).format(row.startTime);
        // Argus's start puts the index line's status in the memo as `indexStatus`.
        const reopened = row.memo?.indexStatus === 'reopened' ? '  reopened' : '';
        const dispatch = dispatchers.get(row.workflowId.split('/')[1] ?? '');
        const blocker = dispatch ? slotBlocker(dispatch, row.workflowId) : null;
        const slot = blocker ? `  waiting-slot (${blocker.path}, behind ${blocker.key})` : '';
        // A run parked or waiting past a bound after its fix PR says what it waits for (STW-653).
        const waitsFor = typeof row.memo?.waitsFor === 'string' ? `\n    ${row.memo.waitsFor}` : '';
        console.log(`  ${row.workflowId}  since ${since}${reopened}${slot}${waitsFor}`);
      }
      console.log('');
    } finally {
      await c.connection.close();
    }
  });

finding
  .command('status')
  .argument('<key>', KEY_HELP, parseKeyArgument)
  .option('--site <site>', 'site slug', parseFindingSlug('site'), FINDINGS_DEFAULT_SITE)
  .description("A finding workflow's state: whether the run is open or how it ended, then the gate, the step and the verdict")
  .action(async (typed: string, opts: { site: string }) => {
    const key = await fullKey(opts.site, typed);
    const c = await client();
    try {
      const id = findingWorkflowId(opts.site, key);
      const handle = c.workflow.getHandle(id);
      let state: FindingState;
      try {
        state = await handle.query(findingStateQuery);
      } catch (err) {
        if (err instanceof WorkflowNotFoundError) fail(`No workflow ${id}. \`steward finding list\` shows the open ones.`);
        throw err;
      }
      // The execution's own status leads: the gate's `done` says the verdict is
      // recorded, not that the run has ended.
      const { end, description } = await readRunEnd(handle);
      const run = runStateLines(end);
      // A wait that is retrying (a PR still open, a token being rotated) is
      // visible only to the server: the query state knows the step, not the
      // attempt or what the last one said.
      const pending = description.raw.pendingActivities ?? [];
      console.log('');
      console.log(`  ${id}`);
      for (const line of run.lines) console.log(`  ${line}`);
      // A closed run's state is history, not a wait.
      if (run.closed) console.log('  last state:');
      const at = run.closed ? '    ' : '  ';
      const step = stepLine(state);
      if (step) console.log(`${at}${step}`);
      // Parked at `verdict` (STW-689): the verdict is held, not written.
      console.log(
        state.status === 'held'
          ? `${at}gate: held (the ${state.verdict?.status ?? 'held'} verdict is not written)`
          : `${at}gate: ${state.status}`,
      );
      for (const activity of pending) {
        const line = pendingActivityLine(activity);
        if (line) console.log(`${at}retrying: ${line}`);
        const next = nextMeasurementLine(activity);
        if (next) console.log(`${at}${next}`);
      }
      // The run knows its PR before `writeFindingFix` lands, and that write can
      // retry for days (STW-680): while it is pending, the PR is this attempt's.
      const recordingPr = state.step === 'fixing' && state.prUrl && pending.some((a) => a.activityType?.name === 'writeFindingFix');
      if (recordingPr) {
        console.log(`${at}PR: ${state.prUrl}  (open; its record is being written)`);
        if (state.issueUrl) console.log(`${at}issue: ${state.issueUrl}`);
      } else if (state.step === 'fixing' && state.issueUrl) {
        console.log(`${at}issue: ${state.issueUrl}  (waiting for the PR)`);
        if (state.prUrl) console.log(`${at}last PR: ${state.prUrl}`);
      } else {
        if (state.prUrl) console.log(`${at}PR: ${state.prUrl}`);
        if (state.issueUrl) console.log(`${at}issue: ${state.issueUrl}`);
      }
      if (state.previewResult) {
        const sha = state.previewSha ? ` at ${state.previewSha.slice(0, 7)}` : '';
        const n = state.previewTests ? ` (test ${state.previewTests})` : '';
        console.log(`${at}preview: ${state.previewResult}${sha}${n}`);
      }
      if (state.fixLogEntry) console.log(`${at}fix log entry: ${state.fixLogEntry}`);
      if (state.fixLogConfirm) console.log(`${at}fix log confirmation: ${state.fixLogConfirm}`);
      if (state.retestRequested) console.log(`${at}retest: asked for; the next preview test starts now`);
      if (state.verdictMeasure) console.log(`${at}measured at verdict: ${state.verdictMeasure}`);
      const waiting = waitingReasonLine(state);
      if (waiting) console.log(`${at}${waiting}`);
      if (state.step === 'waiting-slot') {
        console.log(`${at}${waitingSlotLine(await readDispatchState(c, opts.site), id, state.slotPaths)}`);
      }
      if (state.lastFixError) console.log(`${at}last fix failed: ${state.lastFixError}`);
      if (state.parked) {
        console.log(`${at}parked at ${state.parked.stage} since ${state.parked.since} (${state.parked.kind}): ${state.parked.reason}`);
        console.log(`${at}moves it: ${state.parked.moves}`);
        if (state.parked.commentError) console.log(`${at}the PR comment was not posted: ${state.parked.commentError}`);
        // The fix park (STW-762): its notice, and what stopped the notice or the daily read.
        if (state.parked.noticeUrl) console.log(`${at}notice: ${state.parked.noticeUrl}`);
        if (state.parked.noticeError) console.log(`${at}the notice was not opened: ${state.parked.noticeError}`);
        if (state.parked.readError) console.log(`${at}the last daily read failed: ${state.parked.readError}`);
      }
      // The fix child (STW-762): a person finds and cancels it here.
      if (state.fixWorkflowId && (state.step === 'fixing' || state.step === 'parked' || state.step === 'waiting-fix')) {
        const how = state.step === 'fixing' && !state.fixResult ? '  (running; cancel it to stop the fix)' : '';
        console.log(`${at}fix child: ${state.fixWorkflowId}${how}`);
        if (state.fixResult) console.log(`${at}fix child ended: ${state.fixResult}`);
      }
      if (state.issueClose) console.log(`${at}old fix issue: ${state.issueClose}`);
      if (state.waitNote) console.log(`${at}waiting past its bound: ${state.waitNote}`);
      if (state.verifyWorkflowId && (state.step === 'verifying' || state.step === 'parked')) {
        console.log(`${at}verify: ${state.verifyWorkflowId}`);
      }
      if (state.verdict) {
        console.log(`${at}verdict: ${state.verdict.status} (source ${state.verdict.source}, at ${state.verdict.at})`);
        if (state.verdict.reason) console.log(`${at}reason: ${state.verdict.reason}`);
      }
      if (state.commitSha) console.log(`${at}commit: ${state.commitSha}`);
      console.log('');
    } finally {
      await c.connection.close();
    }
  });

finding
  .command('report')
  .option('--site <site>', 'only this site', parseFindingSlug('site'))
  .option('--markdown', 'print a markdown table for the vault')
  .description(
    'One row per finding run that received a verdict: minutes between approve, issue, PR, merge, deploy and resolved, human PR comments, and the Action\'s cost',
  )
  .action(async (opts: { site?: string; markdown?: boolean }) => {
    const c = await client();
    try {
      const reader = { json: gh, text: ghText };
      const rows: ReportRow[] = [];
      const notes: string[] = [];
      // Hand verifies: a run left short of its own verify takes its row's
      // outcome from the one that finished it.
      const verifies: HandVerify[] = [];
      for await (const info of c.workflow.list({
        query: "WorkflowType='verifyFindingWorkflow' AND ExecutionStatus='Completed'",
      })) {
        if (opts.site && !info.workflowId.startsWith(`verify/${opts.site}/`)) continue;
        const verify = readVerifyHistory(await c.workflow.getHandle(info.workflowId, info.runId).fetchHistory());
        if (verify) verifies.push(verify);
      }
      const runs: { history: Parameters<typeof readRunHistory>[0]; facts: RunFacts }[] = [];
      for await (const info of c.workflow.list({ query: "WorkflowType='findingWorkflow'" })) {
        if (opts.site && !info.workflowId.startsWith(`finding/${opts.site}/`)) continue;
        const history = await c.workflow.getHandle(info.workflowId, info.runId).fetchHistory();
        const facts = readRunHistory(history);
        if (facts.verdict) runs.push({ history, facts });
      }
      const finished = applyHandVerifies(
        runs.map((r) => r.facts),
        verifies,
      );
      const now = new Date();
      for (const [i, { history }] of runs.entries()) {
        const facts = finished[i];
        const answers = await readRunGitHub(facts, reader);
        if (answers.costNote) notes.push(`cost: ${answers.costNote}`);
        const row = buildReportRow(history, answers, facts, now);
        if (row) rows.push(row);
      }
      rows.sort((a, b) => a.approveAt.localeCompare(b.approveAt));
      console.log('');
      if (rows.length === 0) console.log('  No finding run has received a verdict.');
      else console.log(renderFindingReport(rows, { markdown: opts.markdown === true, timeZone: STEWARD_TIMEZONE }));
      console.log('');
      // Notes go to stderr, so a redirected or pasted table stays a table.
      for (const note of notes) console.error(paint(note, DIM));
    } finally {
      await c.connection.close();
    }
  });

finding
  .command('approve')
  .argument('<key>', KEY_HELP, parseKeyArgument)
  .option('--site <site>', 'site slug', parseFindingSlug('site'), FINDINGS_DEFAULT_SITE)
  .option('--reason <text>', 'optional note recorded as the verdict reason', CLI_APPROVE_REASON)
  .description('Approve a finding: signal the workflow, which writes the verdict into the file')
  .action(async (key: string, opts: { site: string; reason: string }) => {
    await sendFindingVerdict(opts.site, await fullKey(opts.site, key), 'approved', opts.reason);
  });

finding
  .command('reject')
  .argument('<key>', KEY_HELP, parseKeyArgument)
  .requiredOption('--reason <text>', 'why the finding was rejected')
  .option('--site <site>', 'site slug', parseFindingSlug('site'), FINDINGS_DEFAULT_SITE)
  .description('Reject a finding: signal the workflow, which writes the verdict into the file')
  .action(async (key: string, opts: { site: string; reason: string }) => {
    if (!opts.reason.trim()) fail('--reason must say why.');
    await sendFindingVerdict(opts.site, await fullKey(opts.site, key), 'rejected', opts.reason);
  });

finding
  .command('recheck')
  .requiredOption('--site <site>', 'site slug', parseFindingSlug('site'))
  .description(
    "Recheck every approved finding of a site on production, on every host its config.yaml declares, and print each outcome. A failing check sets live_on to today and live_by to check; all passing resolves the finding. On a site whose config says after_verdict: watch it measures and writes nothing, and reports each finding's watching run instead. Runs on the hosted worker",
  )
  .action(async (opts: { site: string }) => {
    const c = await client();
    try {
      const workflowId = recheckWorkflowId(opts.site, verifyStamp(new Date().toISOString()));
      console.log(`
  ${WEB_UI}/namespaces/${NAMESPACE}/workflows/${encodeURIComponent(workflowId)}`);
      console.log(`  rechecking ${opts.site}; browser checks take up to a minute each
`);
      const result = await c.workflow.execute(recheckFindingsWorkflow, {
        workflowId,
        taskQueue: QUEUE_FINDINGS,
        args: [{ repo: ARGUS_REPO, site: opts.site }],
        workflowExecutionTimeout: RECHECK_EXECUTION_TIMEOUT,
      });
      for (const row of result.rows) {
        const name = row.keyShort ? `${row.keyShort} ${row.key}` : row.key;
        const commit = row.commitSha ? `  (commit ${row.commitSha.slice(0, 7)})` : '';
        console.log(`  ${name}
    ${row.outcome}${row.detail ? `: ${row.detail}` : ''}${commit}`);
      }
      console.log(`
  ${summariseRecheck(result)}
`);
    } finally {
      await c.connection.close();
    }
  });

finding
  .command('recheck-schedule')
  .argument('<action>', `one of: ${RECHECK_SCHEDULE_ACTIONS.join(' | ')}`)
  .requiredOption('--site <site>', 'site slug', parseFindingSlug('site'))
  .option('--note <text>', 'pause/unpause only: note recorded on the schedule')
  .description("Manage a site's daily findings recheck Schedule")
  .action(async (action: string, opts: { site: string; note?: string }) => {
    if (!isRecheckScheduleAction(action)) {
      fail(`Unknown action "${action}". Expected one of: ${RECHECK_SCHEDULE_ACTIONS.join(', ')}.`);
    }
    if (opts.note !== undefined && action !== 'pause' && action !== 'unpause') {
      fail('--note applies to `pause` and `unpause` only.');
    }
    const options =
      action === 'create'
        ? buildRecheckScheduleOptions({ taskQueue: QUEUE_FINDINGS, input: { repo: ARGUS_REPO, site: opts.site } })
        : undefined;
    const c = await client();
    try {
      const outcome = await runRecheckScheduleAction(action, {
        site: opts.site,
        schedule: c.schedule,
        options,
        note: opts.note,
        timeZone: STEWARD_TIMEZONE,
      });
      console.log('');
      console.log(`  ${outcome.scheduleId}`);
      for (const line of outcome.lines) console.log(`  ${line}`);
      console.log('');
    } finally {
      await c.connection.close();
    }
  });

finding
  .command('fix')
  .argument('<key>', KEY_HELP, parseKeyArgument)
  .option('--site <site>', 'site slug', parseFindingSlug('site'), FINDINGS_DEFAULT_SITE)
  .description(
    'Fix an approved defect under its lifecycle workflow: it starts a fix child on the hosted worker, which opens one PR, or parks with one notice. For sites without auto_fix, and for a retry',
  )
  .action(async (typed: string, opts: { site: string }) => {
    const key = await fullKey(opts.site, typed);
    const c = await client();
    const started = Date.now();
    console.log('');
    try {
      let requested;
      try {
        requested = await requestFindingFix(c, opts.site, key, (line) => console.log(`  ${line}`));
      } catch (err) {
        if (err instanceof FixRefused) {
          await c.connection.close();
          fail(err.message);
        }
        throw err;
      }
      const { workflowId: lifecycleId, webUrl } = fixStarted(requested);
      console.log(`  ${FIX_NEXT_STEP}`);
      console.log(`  ${webUrl}\n`);

      // The run's state is the answer. Ctrl-C here stops the watching, not the fix.
      const elapsed = () => paint(`${Math.round((Date.now() - started) / 1000)}s`.padStart(6), DIM);
      let fixed;
      try {
        fixed = await followFix(
          requested,
          (issueUrl, commented) => console.log(`  ${elapsed()}  ${commented ? 'comment on issue' : 'issue'} ${issueUrl}`),
          { onChild: (childId) => console.log(`  ${elapsed()}  fix child ${childId}`) },
        );
      } catch (err) {
        await c.connection.close();
        fail(err instanceof Error ? err.message : String(err));
      }
      if (fixed.queued) {
        console.log(`  ${elapsed()}  queued: another fix on the same path is in flight`);
        console.log('');
        console.log(`  The attempt goes to the fixer once that fix is live. \`steward finding status ${key}\` names the path and the fix.`);
        console.log('');
        return;
      }
      if (fixed.running) {
        // STW-762: the child outlived the wait. Say what it waits for, from its pending activity.
        const childId = fixed.running.fixWorkflowId;
        const pending = (await c.workflow.getHandle(childId).describe()).raw.pendingActivities ?? [];
        const names = pending.map((a) => a.activityType?.name ?? '');
        const what = names.includes('fixBaseCheck')
          ? 'the base check waits for CI to pass on the head of master (up to three days)'
          : names.includes('fixWork')
            ? 'Work is running the agent and the checks'
            : names.includes('fixPublish')
              ? 'Publish is opening the pull request'
              : 'it is between steps';
        console.log(`  ${elapsed()}  still running: fix child ${childId}`);
        console.log('');
        console.log(`  Not a failure: ${what}. \`steward finding status ${key}\` follows it; cancelling the child stops the fix.`);
        console.log('');
        return;
      }
      console.log(`  ${elapsed()}  PR ${fixed.prUrl}`);
      console.log('');
      if (fixed.recording) {
        console.log(`  The PR is open, and its record is being written. \`steward finding status ${key}\` shows the write.`);
      } else {
        console.log(`  ${lifecycleId} now waits for the merge. \`steward finding status ${key}\` shows the step.`);
      }
      console.log('');
    } finally {
      await c.connection.close();
    }
  });

finding
  .command('retest')
  .argument('<key>', KEY_HELP, parseKeyArgument)
  .option('--site <site>', 'site slug', parseFindingSlug('site'), FINDINGS_DEFAULT_SITE)
  .description(
    "Test the open fix PR's head on its preview again, after the check or Steward was corrected. A new commit on the PR is tested without this",
  )
  .action(async (typed: string, opts: { site: string }) => {
    const key = await fullKey(opts.site, typed);
    const c = await client();
    try {
      let accepted;
      try {
        accepted = await requestRetest(c, opts.site, key, new Date().toISOString());
      } catch (err) {
        if (err instanceof RetestRefused) {
          await c.connection.close();
          fail(err.message);
        }
        throw err;
      }
      const sha = accepted.testedSha ? ` (last tested at ${accepted.testedSha.slice(0, 7)})` : '';
      console.log('');
      console.log(`  Steward tests ${accepted.prUrl}${sha} again: preview test ${accepted.test}.`);
      console.log(`  \`steward finding status ${key}\` shows the result once the preview is measured.`);
      console.log('');
    } finally {
      await c.connection.close();
    }
  });

finding
  .command('resume')
  .argument('<key>', KEY_HELP, parseKeyArgument)
  .option('--site <site>', 'site slug', parseFindingSlug('site'), FINDINGS_DEFAULT_SITE)
  .description(
    'Run a parked finding run\'s stage again: the verify after a failed or broken check, or the wait or write that failed. `steward finding status` says where it is parked',
  )
  .action(async (typed: string, opts: { site: string }) => {
    const key = await fullKey(opts.site, typed);
    const c = await client();
    try {
      let accepted;
      try {
        accepted = await requestResume(c, opts.site, key, new Date().toISOString());
      } catch (err) {
        if (err instanceof ResumeRefused) {
          await c.connection.close();
          fail(err.message);
        }
        throw err;
      }
      console.log('');
      console.log(`  ${accepted.workflowId}: ${resumedLine(key, accepted)}`);
      console.log('');
    } finally {
      await c.connection.close();
    }
  });

finding
  .command('measure-now')
  .argument('<key>', KEY_HELP, parseKeyArgument)
  .option('--site <site>', 'site slug', parseFindingSlug('site'), 'temporal-io')
  .description(
    'Measure a watching finding run on production now, instead of at its next daily window. Only a site with no fixer watches, so --site defaults to temporal-io. `steward finding status` shows the result',
  )
  .action(async (typed: string, opts: { site: string }) => {
    const key = await fullKey(opts.site, typed);
    const c = await client();
    try {
      let accepted;
      try {
        accepted = await requestMeasureNow(c, opts.site, key, new Date().toISOString());
      } catch (err) {
        if (err instanceof MeasureNowRefused) {
          await c.connection.close();
          fail(err.message);
        }
        throw err;
      }
      console.log('');
      console.log(`  ${accepted.workflowId}: ${measuredNowLine(key)}`);
      console.log('');
    } finally {
      await c.connection.close();
    }
  });

const keys = program
  .command('keys')
  .description("Steward's Web Bot Auth signing key (src/lib/agent-audit/request-signing.ts)");

keys
  .command('generate')
  .option('--json', 'print the pair as one JSON object rather than the instructions')
  .description('Print a new Ed25519 key pair as JWK. Writes nothing: store both halves yourself')
  .action((opts: { json?: boolean }) => {
    runKeysGenerate(opts);
  });

const credential = program
  .command('credential')
  .description('Rotate a credential through issue, store, push, verify and retire (src/lib/credential-rotate.ts)');

credential
  .command('rotate <name>')
  .option('--duration <duration>', 'lifetime of the new key, for example 90d or 4d12h', '90d')
  .option('--dry-run', 'print the plan and make no call')
  .option('--from-op', 'the new value is already in its 1Password item: skip issue and store')
  .option('--restart', 'discard the stored progress of an earlier run and start again')
  .option('--service-account-id <id>', 'the Temporal Cloud service account id, when the lookup by name fails')
  .option('--checkout <dir>', 'the main checkout, which holds agents/steward/.env and the Railway link (default: the main checkout of this repository)')
  .description(
    'Issue a new key, store it in 1Password, set it on Railway, rewrite its .env line, wait for the redeploy, verify it and retire the old key',
  )
  .action(
    async (
      name: string,
      opts: { duration: string; dryRun?: boolean; fromOp?: boolean; restart?: boolean; serviceAccountId?: string; checkout?: string },
    ) => {
      const { RotateStopped, rotateCredential } = await import('./lib/credential-rotate.js');
      const { CREDENTIALS, STEWARD_TARGET, STEWARD_VERIFIERS, credentialNames } = await import('./lib/credentials.js');
      const { createRealDeps, mainCheckout } = await import('./lib/credential-rotate-deps.js');
      const spec = CREDENTIALS[name];
      if (!spec) fail(`${name} is not a credential this command rotates. Choose one of: ${credentialNames().join(', ')}.`);
      const { deps } = createRealDeps({
        checkout: opts.checkout ? path.resolve(opts.checkout) : await mainCheckout(REPO_ROOT),
        envFile: 'agents/steward/.env',
        target: STEWARD_TARGET,
        verifiers: STEWARD_VERIFIERS,
        timeZone: STEWARD_TIMEZONE,
        log: (line) => console.log(line),
      });
      console.log('');
      try {
        const result = await rotateCredential(
          spec,
          STEWARD_TARGET,
          {
            duration: opts.duration,
            dryRun: opts.dryRun === true,
            fromOp: opts.fromOp === true,
            restart: opts.restart === true,
            serviceAccountId: opts.serviceAccountId,
          },
          deps,
        );
        if (opts.dryRun) {
          console.log('');
          return;
        }
        console.log('');
        for (const warning of result.warnings) console.log(`  Fix by hand: ${warning}`);
        if (result.completed) {
          console.log(`  ${paint(`${name} rotated.`, GREEN)} Deployment ${result.deploymentId ?? 'unknown'}.`);
        } else {
          console.log(`  ${name} is rotated and verified. Left: ${result.remaining.join(', ')}. Rerun the same command to finish.`);
        }
        console.log('');
      } catch (err) {
        if (err instanceof RotateStopped) {
          console.error(`\n  Stopped at ${err.step}: ${err.message}`);
          if (err.step !== 'preflight') {
            console.error(`  Left to do: ${err.remaining.join(', ')}. Rerun the same command to resume.\n`);
          }
          process.exit(1);
        }
        throw err;
      }
    },
  );

/** Opens a URL in the default browser, detached, without waiting for it. */
async function openInBrowser(url: string): Promise<void> {
  const { spawn } = await import('node:child_process');
  const [command, args] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => console.log(`  ${paint(`Could not open a browser; open ${url} yourself.`, DIM)}`));
  child.unref();
}

/**
 * Starts a detached `steward console --no-open --port <port>` for `POST /api/restart`. It goes through the
 * shim, so it runs whatever the checkout holds now. Its output goes to `.cache/console-restart.log`, its own
 * file: the cmd redirect that started this process from the launcher holds `console.log` without write
 * sharing, so a second open for append fails with EBUSY on Windows (2026-11-01). No log beats no restart.
 */
function spawnReplacementConsole(port: number): void {
  const cacheDir = path.join(STEWARD_DIR, '.cache');
  fsSync.mkdirSync(cacheDir, { recursive: true });
  let log: number | 'ignore' = 'ignore';
  try {
    log = fsSync.openSync(path.join(cacheDir, 'console-restart.log'), 'a');
  } catch {
    log = 'ignore';
  }
  const child = spawn(process.execPath, [path.join(STEWARD_DIR, 'scripts', 'steward.mjs'), 'console', '--no-open', '--port', String(port)], {
    cwd: STEWARD_DIR,
    detached: true,
    stdio: ['ignore', log, log],
    windowsHide: true,
    env: { ...process.env, STEWARD_CONSOLE_REPLACES: '1' },
  });
  child.unref();
  if (log !== 'ignore') fsSync.closeSync(log);
}

program
  .command('console')
  .option('--port <n>', 'port on 127.0.0.1', String(8766))
  .option('--no-open', 'print the URL without opening the browser')
  .description(
    'Serve the findings page on 127.0.0.1: every finding, filtered and sorted, opened beside the list to approve or reject',
  )
  .action(async (opts: { port: string; open: boolean }) => {
    const port = Number(opts.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) fail(`--port ${opts.port} is not a port number.`);
    const { startConsoleServer } = await import('./console/server.js');
    const { createFindingsLoader } = await import('./console/findings-model.js');
    const { readConsoleCommit } = await import('./console/commit.js');
    const { commit, behindMaster } = await readConsoleCommit(REPO_ROOT);
    const c = await client();
    const loader = createFindingsLoader({ repo: ARGUS_REPO, ghJson: (p) => gh(p), client: c });
    const options = {
      port,
      loadFindings: () => loader.load(),
      sendVerdict: (request: Parameters<typeof sendVerdict>[0]) => sendVerdict(request, { client: c }),
      runFix: async (site: string, key: string) => fixStarted(await requestFindingFix(c, site, key, () => {}, 'console')),
      runVerify: (site: string, key: string) =>
        launchVerify(c, site, key, ({ workflowId, finished, error }) => {
          if (error) console.error('steward console: verify %s failed:', workflowId, error);
          else console.error('steward console: verify %s ended %s', workflowId, finished?.result.outcome);
        }),
      timeZone: STEWARD_TIMEZONE,
      webUi: WEB_UI,
      namespace: NAMESPACE,
      fontsDir: path.join(REPO_ROOT, 'public', 'fonts'),
      commit,
      behindMaster,
      spawnReplacement: spawnReplacementConsole,
      exitProcess: () => void c.connection.close().finally(() => process.exit(0)),
    };
    let server;
    try {
      server = await startConsoleServer(options);
    } catch (err) {
      // A replacement started by POST /api/restart reaches the port before the old process has released it.
      let last = err;
      for (let waited = 0; process.env.STEWARD_CONSOLE_REPLACES && (last as NodeJS.ErrnoException).code === 'EADDRINUSE' && waited < 15_000; waited += 250) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        try {
          server = await startConsoleServer(options);
          break;
        } catch (retry) {
          last = retry;
        }
      }
      if (!server) {
        await c.connection.close();
        if ((last as NodeJS.ErrnoException).code === 'EADDRINUSE') fail(`Port ${port} is in use. Pass --port.`);
        throw last;
      }
    }
    console.log('');
    console.log(`  ${BOLD}steward console${RESET}  ${server.url}`);
    console.log(`  ${paint('Loopback only. Ctrl-C stops it.', DIM)}`);
    console.log('');
    if (opts.open) await openInBrowser(server.url);
    const stop = async () => {
      await server.close();
      await c.connection.close();
      process.exit(0);
    };
    process.once('SIGINT', () => void stop());
    process.once('SIGTERM', () => void stop());
  });

program
  .command('mcp-serve')
  .description(
    'Serves audit_site over MCP, backed by local Temporal. Needs a worker. Loopback only by ' +
      'default; put a tunnel in front of it to let an agent elsewhere call it.',
  )
  .option('--port <n>', `TCP port to listen on (default: ${MCP_PORT})`)
  .option('--host <host>', `address to bind (default: ${MCP_HOST})`)
  .option(
    '--allow-host <hostname>',
    'accept requests carrying this Host header, on top of loopback — the tunnel hostname for a ' +
      'tunnelled session. Repeatable.',
    (value: string, previous: string[]) => [...previous, value],
    [] as string[],
  )
  .action(async (opts: { port?: string; host?: string; allowHost: string[] }) => {
    // Lazy: the MCP SDK is a large import graph and no other verb needs it.
    const { startMcpHttpServer, MCP_PATH } = await import('./mcp/http.js');

    const port = Number(opts.port ?? MCP_PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      fail(`--port must be a TCP port number, got "${opts.port}".`);
    }
    const host = opts.host ?? MCP_HOST;
    const allowedHosts = [...MCP_ALLOWED_HOSTS, ...opts.allowHost];

    const c = await client();
    const server = await startMcpHttpServer({ client: c, host, port, allowedHosts });

    console.log('');
    console.log(`  ${BOLD}MCP server${RESET}  http://${host}:${server.port}${MCP_PATH}`);
    console.log(`  ${paint('tools', DIM)}     audit_site(url, fast?) — returns a workflow ID, does not wait`);
    console.log(`  ${paint('', DIM)}          get_audit(workflowId, view) — status, report or summary`);
    console.log(`  ${paint('resources', DIM)} steward://audit/<workflowId>/{status,report,summary}`);
    console.log(`  ${paint('health', DIM)}    http://${host}:${server.port}/healthz`);
    console.log(
      `  ${paint('hosts', DIM)}     ${allowedHosts.length ? `loopback plus ${allowedHosts.join(', ')}` : 'loopback only — a tunnel needs --allow-host <hostname>'}`,
    );
    console.log('');
    console.log(`  ${paint('A worker must be running (`steward up`) or nothing executes.', DIM)}`);
    console.log(
      `  ${paint('Exposed through a tunnel this is unauthenticated and rate-limited by nothing —', DIM)}`,
    );
    console.log(`  ${paint('run it attended, and take the tunnel down afterwards.', DIM)}`);
    console.log('');
    console.log(`  ${paint('Ctrl-C to stop.', DIM)}`);
    console.log('');

    // The verb is the server: it holds the process open until the operator stops
    // it, and closes the Temporal connection on the way out so a repeated
    // start/stop cycle does not leak one per run.
    const stop = async () => {
      await server.close();
      await c.connection.close();
      process.exit(0);
    };
    process.on('SIGINT', () => void stop());
    process.on('SIGTERM', () => void stop());
    await new Promise(() => {});
  });

/**
 * A failed workflow reaches the CLI as `WorkflowFailedError: Workflow
 * execution failed` with the real reason buried on `.cause` — which told the
 * operator nothing at all. Walk the chain and print the innermost message that
 * says something specific, so a guard that fires actually explains itself.
 */
function describeCliError(err: unknown): string {
  const GENERIC = ['Workflow execution failed', 'Activity task failed'];
  let current: unknown = err;
  let best = '';
  for (let depth = 0; current instanceof Error && depth < 6; depth++) {
    if (current.message && !GENERIC.includes(current.message)) best = current.message;
    current = (current as Error).cause;
  }
  return best || (err instanceof Error ? err.message : String(err));
}

/**
 * One verify run, start to result. The input is resolved HERE and frozen into
 * the workflow (design rule 10): the repository, the paths, the origin and the
 * instant the ID is stamped with. A `--root` puts the paths under a scratch
 * copy, and the finding's lifecycle run is then left alone: it belongs to the
 * real finding, not the copy.
 */
async function verifyOneFinding(
  c: Client,
  site: string,
  key: string,
  reason?: string,
  root?: string,
): Promise<VerifyFindingResult> {
  const begun = await startVerify(c, site, key, { reason, root });
  const { workflowId, input, handle } = begun;
  const started = Date.now();
  console.log(`\n  verifying ${key}`);
  if (root) console.log(`  root: ${root}, so the run reads and writes ${input.findingPath} and ${input.indexPath}`);
  console.log(`  ${WEB_UI}/namespaces/${NAMESPACE}/workflows/${encodeURIComponent(workflowId)}\n`);

  let done = false;
  const result = finishVerify(c, site, key, begun).finally(() => {
    done = true;
  });
  result.catch(() => undefined);
  let step = '';
  while (!done) {
    try {
      const state = await handle.query(verifyFindingStateQuery);
      if (state.step !== step) {
        step = state.step;
        console.log(`  ${paint(`${Math.round((Date.now() - started) / 1000)}s`.padStart(5), DIM)}  ${step}`);
      }
    } catch {
      /* no worker yet, or the workflow just closed: the result says which */
    }
    await Promise.race([result.catch(() => undefined), new Promise((r) => setTimeout(r, 3000))]);
  }
  const { result: verified, lifecycle } = await result;

  console.log('');
  console.log(`  checks from: ${verifySourceLabel(verified.source)}`);
  for (const [i, check] of verified.block.entries()) {
    const row = verified.checks.find((r) => r.n === i + 1);
    const at = row?.viewport ?? check.viewport;
    if (Array.isArray(check.url)) {
      console.log(`  check ${i + 1}: ${check.kind} on ${check.url.length} URLs`);
      for (const url of check.url) console.log(`    ${url}`);
    } else {
      console.log(`  check ${i + 1}: ${check.kind} ${check.url}${at ? ` at ${at}` : ''}`);
    }
    console.log(`    expect: ${JSON.stringify(check.expect)}`);
    if (row) {
      console.log(`    expected: ${row.expected}`);
      console.log(`    measured: ${row.measured}`);
      console.log(`    ${row.pass ? paint('pass', GREEN) : paint('fail', RED)}`);
    }
  }
  if (verified.deploy) {
    const why = verified.hasBlock === false ? 'has no verify block' : 'has an empty verify block';
    console.log(`  no check: the finding ${why}, so the deploy is the evidence`);
    console.log(`    PR: ${verified.deploy.prUrl}`);
    console.log(`    merge commit: ${verified.deploy.mergeSha}`);
    console.log(`    production serves: ${verified.deploy.liveSha}, which contains it`);
  }
  if (verified.outcome === 'unverifiable') {
    const why = verified.hasBlock === false ? 'has no verify block' : 'has an empty verify block';
    console.log(`  ${BOLD}unverifiable${RESET}: the finding ${why}. Nothing was written.`);
  } else {
    const colour = verified.outcome === 'reopened' ? RED : GREEN;
    console.log(
      `  ${BOLD}${paint(verified.outcome, colour)}${RESET}  finding commit ${verified.findingCommitSha ?? 'none (it already said so)'}`,
    );
  }
  if (root) {
    console.log(`  a scratch copy under ${root}: no lifecycle run is touched`);
  } else if (lifecycle?.closed === 'cancelled') {
    console.log(`  cancelled ${lifecycle.id}: the fix is live, so the run has nothing left to do`);
  } else if (lifecycle?.closed === 'requested') {
    console.log(`  cancel requested for ${lifecycle.id}; it had not closed after ${LIFECYCLE_CANCEL_WAIT_MS / 1000}s`);
  }
  console.log('');
  return verified;
}

finding
  .command('verify')
  .argument('[key]', KEY_HELP, parseKeyArgument)
  .option('--site <site>', 'site slug', parseFindingSlug('site'), FINDINGS_DEFAULT_SITE)
  .option('--all-fixing', "every `fixing` finding of the site, one at a time")
  .option('--pr <url>', 'an approved finding fixed outside its run: record this merged PR as its fix, then verify', parsePrOption)
  .option('--reason <text>', 'one line for the Verification section, attributed to the CLI')
  .option('--root <prefix>', 'a scratch copy, scratch/<name>: read and write <prefix>/sites/<site>/findings, not the real store', parseRootOption)
  .description(
    "Verify a fixed finding on production, fixing or reopened with its PR merged: run the finding's own checks and write resolved or reopened, or, with no checks, confirm the fix by its deploy. Runs on the hosted worker",
  )
  .action(async (typed: string | undefined, opts: { site: string; allFixing?: boolean; pr?: string; reason?: string; root?: string }) => {
    if (Boolean(typed) === Boolean(opts.allFixing)) fail('Give one finding key, or --all-fixing.');
    if (opts.pr && opts.allFixing) fail('--pr names the fix of one finding; give its key, not --all-fixing.');
    if (opts.root && (opts.allFixing || opts.pr)) {
      fail('--root verifies one scratch copy as it stands; give its key, without --all-fixing or --pr.');
    }
    if (opts.reason !== undefined && !opts.reason.trim()) fail('--reason must say something, or be left out.');
    // The origin is this site's. Another site's would ride in its own config.
    if (opts.site !== FINDINGS_DEFAULT_SITE) {
      fail(`verify knows the production origin of ${FINDINGS_DEFAULT_SITE} only, not ${opts.site}.`);
    }
    const key = typed ? await fullKey(opts.site, typed) : undefined;
    if (key && opts.pr) {
      try {
        const written = await recordHandFix(
          { repo: ARGUS_REPO, readFinding: (p) => readFinding(ARGUS_REPO, p), readPr: readPrState, writeFix: writeFindingFix },
          opts.site,
          key,
          opts.pr,
        );
        console.log(`\n  ${key} is fixing with ${opts.pr}  (commit ${written.commitSha ?? 'none (it already said so)'})`);
      } catch (err) {
        if (err instanceof VerifyRefused) fail(err.message);
        throw err;
      }
    }
    const keys = key
      ? [key]
      : (await readFindingsIndex(ARGUS_REPO, opts.site)).filter((line) => line.status === 'fixing').map((line) => line.key);
    if (keys.length === 0) {
      console.log(`\n  No finding of ${opts.site} is fixing.\n`);
      return;
    }
    const c = await client();
    const outcomes: { key: string; outcome: string }[] = [];
    try {
      for (const one of keys) {
        try {
          // A run parked after its fix PR verifies inside itself (STW-653): a
          // verify beside it would decide the file without telling the run.
          const parked = !opts.root && !opts.pr ? await parkedRun(c, opts.site, one) : null;
          if (parked) {
            // Only a park at its verify is a verify; any other names the command that moves it.
            if (parked.parked?.stage !== 'verify') throw new Error(parkedElsewhereLine(one, parked));
            const accepted = await requestResume(c, opts.site, one, new Date().toISOString());
            console.log(`\n  ${one} is parked in ${accepted.workflowId}, so the run verifies it.\n  ${resumedLine(one, accepted)}\n`);
            outcomes.push({ key: one, outcome: 'resumed in its run' });
            continue;
          }
          outcomes.push({ key: one, outcome: (await verifyOneFinding(c, opts.site, one, opts.reason?.trim(), opts.root)).outcome });
        } catch (err) {
          if (!opts.allFixing) throw err;
          // One finding's failure must not stop the rest of the list.
          const cause = describeCliError(err);
          console.log(`  ${paint('failed', RED)}: ${cause}\n`);
          outcomes.push({ key: one, outcome: `failed: ${cause}` });
        }
      }
      if (opts.allFixing) {
        console.log(`  ${BOLD}${keys.length} fixing finding${keys.length === 1 ? '' : 's'}${RESET}`);
        for (const row of outcomes) console.log(`  ${row.key}  ${row.outcome}`);
        console.log('');
      }
    } finally {
      await c.connection.close();
    }
  });

const fixLog = program.command('fix-log').description('The public fix log at /fix-log/');

fixLog
  .command('backfill')
  .description(
    'Draft a fix log entry for every merged fix that has none, commit each to one branch and open one pull request against master. Never merges.',
  )
  .option('--site <site>', 'site slug in the findings store', parseFindingSlug('site'), FINDINGS_DEFAULT_SITE)
  .option('--dry-run', 'list what it would draft; write nothing and open nothing', false)
  .option('--only <keys>', 'limit it to these finding keys, comma-separated, short or full (MP-1,MP-2)')
  .action(async (opts: { site: string; dryRun: boolean; only?: string }) => {
    // The run reads every finding, so it matches either form itself.
    const only = opts.only
      ? new Set(opts.only.split(',').map((k) => k.trim()).filter(Boolean).map(parseKeyArgument))
      : undefined;
    const { backfillCredentialRefusal, backfillGitHub } = await import('./lib/fix-log-backfill-github.js');
    const refusal = backfillCredentialRefusal(process.env, opts.dryRun);
    if (refusal) fail(refusal);
    const { runFixLogBackfill } = await import('./lib/fix-log-backfill.js');
    const { fixLogSend } = await import('./lib/llm.js');
    const { GITHUB_REPO } = await import('./config.js');
    const report = await runFixLogBackfill(
      { siteRepo: GITHUB_REPO, findingsRepo: ARGUS_REPO, site: opts.site, dryRun: opts.dryRun, only },
      { github: backfillGitHub(), send: opts.dryRun ? undefined : fixLogSend(), print: (line) => console.log(`  ${line}`) },
    );
    if (report.stopped) {
      console.log(`\n  The run stopped at ${report.stopped}\n  Mend the credential and run it again; it resumes from the branch.\n`);
      process.exit(1);
    }
    if (report.withheld.length > 0) {
      const many = report.withheld.length > 1;
      console.log(`\n  ${report.withheld.length} entr${many ? 'ies' : 'y'} withheld, the reviewer's objections could not be removed: ${report.withheld.map((w) => w.key).join(', ')}. Nothing was committed for ${many ? 'them' : 'it'}.\n`);
    }
    if (report.failed.length > 0) {
      console.log(`\n  ${report.failed.length} draft${report.failed.length === 1 ? '' : 's'} failed:${report.failed.map((f) => f.key).join(', ')}. A second run retries them.\n`);
      process.exit(1);
    }
  });

fixLog
  .command('confirm')
  .argument('<key>', KEY_HELP, parseKeyArgument)
  .description(
    "Complete one entry on master with the facts production confirmed, as findingWorkflow does after a verify: open a pull request that touches that entry's confirmed fields only, and merge it when its checks pass. For an entry whose run was past its verify when the step shipped.",
  )
  .option('--site <site>', 'site slug in the findings store', parseFindingSlug('site'), FINDINGS_DEFAULT_SITE)
  .action(async (key: string, opts: { site: string }) => {
    const { confirmFixLogEntryNow } = await import('./activities/fix-log-confirm.js');
    const found = await resolveFinding({ repo: ARGUS_REPO, site: opts.site, key });
    const prUrl = (found.data.links as { pr?: unknown } | undefined)?.pr;
    // Before its fix a finding has no entry to confirm, whatever its links say.
    if (typeof prUrl !== 'string' || ['proposed', 'rejected', 'approved'].includes(String(found.data.status))) {
      fail(`${found.keyShort} (${found.key}) in ${opts.site} has no fix pull request to confirm.`);
    }
    const line = await confirmFixLogEntryNow(
      { repo: ARGUS_REPO, findingPath: found.findingPath, key: found.keyShort, prUrl: prUrl as string },
      { print: (l) => console.log(`  ${l}`) },
    );
    console.log(`\n  fix log confirmation: ${line}\n`);
    if (line.startsWith('left open')) process.exit(1);
  });

program.parseAsync(process.argv).catch((err) => {
  console.error(`\n  ${describeCliError(err)}\n`);
  process.exit(1);
});
