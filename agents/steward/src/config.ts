import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { unresolvedReferenceRefusal } from './lib/env-reference.js';
import { NO_SITE_DIR, resolveSiteDir } from './lib/site-dir.js';
import { guardTestCredentials, TEST_GUARDED_VARIABLES } from './lib/test-credential-guard.js';

const here = path.dirname(fileURLToPath(import.meta.url));

/** agents/steward */
export const STEWARD_DIR = path.resolve(here, '..');

/**
 * Loads `agents/steward/.env` into `process.env`.
 *
 * Hand-rolled rather than pulling in `dotenv`: the file holds a handful of
 * `KEY=value` lines and the parsing rules that matter here fit in ten lines.
 *
 * **Already-set variables always win.** An explicit `ANTHROPIC_API_KEY=... npm
 * run …` or a CI secret must not be silently overridden by a stale local file —
 * that failure mode is invisible and sends requests under the wrong credential.
 *
 * A line may hold a 1Password reference (`op://...`); the `steward` launcher resolves it with
 * `op run`, and the guard below stops the process when one is left (`lib/env-reference.ts`).
 *
 * Values are never logged. The file is gitignored (`.gitignore`), and nothing in
 * Steward puts a secret into a workflow input or result, where Temporal
 * would persist it in history (spec §13).
 *
 * `skip` names variables the file must not supply: in a test process, the credentials
 * (`lib/test-credential-guard.ts`).
 */
function loadDotEnv(skip: ReadonlySet<string>): void {
  const envPath = path.join(STEWARD_DIR, '.env');
  let raw: string;
  try {
    raw = fs.readFileSync(envPath, 'utf8');
  } catch {
    return; // No .env is fine — the real environment may already carry the vars.
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!key || skip.has(key) || process.env[key] !== undefined) continue;
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

// A test process never gets a real credential, whatever flags started it: the guard blanks
// them before `.env` is read, and the read leaves them out. Outside a test run this is a no-op.
loadDotEnv(new Set(guardTestCredentials() ? TEST_GUARDED_VARIABLES : []));

// A 1Password reference that `op run` did not resolve would go out as a credential.
// Stop here, before anything reads a variable. The message names the variable, never a value.
const unresolved = unresolvedReferenceRefusal();
if (unresolved !== null) {
  console.error(`
${unresolved}
`);
  process.exit(1);
}

/**
 * The real checkout containing `agents/steward`, derived from this file's own
 * location and therefore **never** affected by `STEWARD_SITE_DIR`.
 *
 * Steward's own artifacts — `reviews/`, caches, the Vale binary — always live
 * under `STEWARD_DIR`, no matter which content tree is being reviewed. Anchoring
 * their paths here rather than on `SITE_DIR` is what keeps them findable when the
 * site root is redirected (Phase 1b shipped a `readArchivedReport` that joined an
 * archive path onto `SITE_DIR` and silently rendered no findings under
 * redirection — that coupling is the bug this constant exists to prevent).
 */
export const REPO_ROOT = path.resolve(STEWARD_DIR, '..', '..');

/**
 * The content tree under review. `STEWARD_SITE_DIR` overrides it. A test process that
 * sets none gets an empty directory, not the checkout: `resolveSiteDir` says why.
 */
export const SITE_DIR = resolveSiteDir(REPO_ROOT);
if (SITE_DIR === NO_SITE_DIR) fs.mkdirSync(NO_SITE_DIR, { recursive: true });

export const WORKTREE_DIR =
  process.env.STEWARD_WORKTREE_DIR ??
  path.resolve(SITE_DIR, '..', 'mattpyle.com-steward-worktree');

/**
 * The fixer's own worktree, beside the build audit's rather than shared with it.
 *
 * A fixer run holds its checkout for as long as Claude Code works in it, which
 * is tens of minutes. Sharing `WORKTREE_DIR` would mean sharing its lock, and a
 * publish would wait behind a model.
 */
export const FIXER_WORKTREE_DIR =
  process.env.STEWARD_FIXER_WORKTREE_DIR ??
  path.resolve(SITE_DIR, '..', 'mattpyle.com-fixer-worktree');

export const PROD_ORIGIN = process.env.STEWARD_PROD_ORIGIN ?? 'https://www.mattpyle.com';

/**
 * The sitemap URL `resolveAuditUrls` fetches at run time (scorecard-audit-spec.md
 * §5.4). **Not** a canonical page list — the sitemap itself is the source of
 * truth for "what pages are live". This constant is a CLI-resolved default,
 * consumed by the workflow only via the input (design rule 3): a decision the
 * workflow re-read from here at replay would rewrite the past for any run
 * still in flight.
 */
export const SITEMAP_URL = `${PROD_ORIGIN}/sitemap-index.xml`;

/** Default staleness threshold for the publish gate (spec §6), CLI-overridable via `--max-age-days`. */
export const SCORECARD_MAX_AGE_DAYS_DEFAULT = 7;

/**
 * The IANA timezone a scorecard run's calendar date (`iso`) is computed in
 * (spec §5.1). Matt is based in the Pacific timezone, so a run kicked off
 * after ~5pm Pacific dates itself the *next* UTC calendar day if left to
 * `new Date().toISOString()` — this is the fix for that. Resolved once, in
 * `resolveRunStamp`, an activity (not read inline in the workflow) so the
 * result is durable in history and replay-safe.
 */
export const STEWARD_TIMEZONE = process.env.STEWARD_TIMEZONE ?? 'America/Vancouver';

/** Repo-relative path to the public run-log (spec §5.1). */
export const SCORECARD_RUNS_PATH = 'src/data/scorecard-runs.json';

export const GITHUB_REPO = process.env.STEWARD_GITHUB_REPO ?? 'mattpyle/mattpyle.com-website';

/**
 * The findings store: the private repository Argus files into, one site per
 * folder (`sites/<site>/findings/`). The same GitHub App installation reaches it, which
 * is why the app is installed on both repositories.
 *
 * Read by the CLI and its libraries, never by workflow code (design rule
 * 10): the repository rides in each finding workflow's input.
 */
export const ARGUS_REPO = process.env.ARGUS_REPO ?? 'mattpyle/argus';

/** The site a `steward finding` verb means when `--site` is not given. */
export const FINDINGS_DEFAULT_SITE = 'mattpyle-com';

/**
 * Where run-health signals are sent: the project ping base of the external
 * dead-man's-switch service, e.g. `https://hc-ping.com/<ping-key>`.
 *
 * **One value for every signal.** `lib/run-health.ts` appends a per-check slug,
 * so a new signal is a code constant rather than another variable to set in two
 * places and forget in one. Unset means alerting is off, which is the state of a
 * fresh clone and of every test process, and every send path treats it as a
 * no-op rather than an error (`lib/health-ping.ts`).
 *
 * Configuration, not a secret in the sense the other three are — but it is still
 * read from the environment at execution time inside an activity and never put
 * into a workflow input, because a URL frozen into history is a URL that cannot
 * be changed for runs already open (spec §13).
 */
export const HEALTHCHECK_BASE = (process.env.STEWARD_HEALTHCHECK_BASE ?? '').replace(/\/+$/, '');

/**
 * The Temporal Cloud OpenMetrics endpoint, and the key that reads it.
 *
 * A second credential rather than `TEMPORAL_API_KEY`: the metrics endpoint takes
 * an account-level Metrics Read-Only role, and the key the workers connect with
 * is namespace-scoped and cannot read it. Splitting them also means the sampler
 * holds the narrower of the two.
 *
 * **Unset means the check is off**, the same contract `HEALTHCHECK_BASE` has and
 * for the same reason: a fresh clone and every test process run without it, and
 * a usage sample that cannot be taken must never be able to fail the run it
 * rides on. The hosted worker's ready line says which state it is in.
 *
 * Read at execution time inside an activity, never a workflow input (spec §13).
 */
export const METRICS_API_KEY = process.env.TEMPORAL_METRICS_API_KEY ?? '';

/** Account-wide: one endpoint serves every namespace, filtered by label. */
export const METRICS_ENDPOINT = 'https://metrics.temporal.io/v1/metrics';

export const MODEL = process.env.STEWARD_MODEL ?? 'claude-sonnet-4-6';

/**
 * The model that drafts a fix log entry (`lib/fix-log-draft.ts`). Its own setting, not
 * `MODEL`. It defaults to `claude-sonnet-5-5`, chosen on 2026-11-27 after the second
 * backfill ran on Opus with a review pass beside the writer. `acceptsTemperature` in
 * `lib/llm.ts` still gates the temperature, so none is sent to it.
 */
export const FIX_LOG_MODEL = process.env.STEWARD_FIX_LOG_MODEL || 'claude-sonnet-5-5';

/**
 * The model Claude Code runs a fix on (`activities/fix-attempt.ts`). Its own
 * setting, not `MODEL`, which is the review model. It defaults to
 * `claude-opus-5-5`, the model record STW-755 measured a fix on. Work reads it
 * when it runs, and its result records the model Claude Code reports.
 */
export const FIX_MODEL = process.env.STEWARD_FIX_MODEL || 'claude-opus-5-5';

export const TEMPORAL_ADDRESS = process.env.TEMPORAL_ADDRESS ?? 'localhost:7233';
export const NAMESPACE = process.env.TEMPORAL_NAMESPACE ?? 'default';

/**
 * The Temporal Cloud API key, read from `agents/steward/.env` and nowhere else.
 *
 * Never logged, never put into a workflow input or result, and never passed as
 * an argv — the same rule the other two secrets in that file follow (spec §13).
 */
const TEMPORAL_API_KEY = process.env.TEMPORAL_API_KEY ?? '';

/**
 * Which service Steward talks to. The API key is the switch: Cloud refuses an
 * unauthenticated connection, and the local dev server has no use for one, so
 * "a key is present" and "we mean Cloud" are the same condition. Address and
 * namespace alone cannot decide it — both have local defaults that a Cloud
 * setup also has to override, so keying off either would make a half-configured
 * environment look like a complete one.
 */
export const IS_TEMPORAL_CLOUD = TEMPORAL_API_KEY !== '';

/** Loopback forms the dev server binds. Anything else is a remote service. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function isLoopbackAddress(address: string): boolean {
  const host = address.startsWith('[')
    ? address.slice(0, address.indexOf(']') + 1)
    : address.split(':')[0];
  return LOOPBACK_HOSTS.has(host);
}

/**
 * The one connection shape both the client (`@temporalio/client`) and the
 * worker (`@temporalio/worker`) build from, so the two can never drift into
 * talking to different services. Structural, with no `@temporalio` import: this
 * module is on the import path of surfaces that must not pull the SDK in.
 *
 * `metadata['temporal-namespace']` is redundant against the namespace endpoint
 * but not free to omit: API-key auth against a regional endpoint fails with a
 * bare `Request unauthorized` without it, and that error names nothing useful.
 * Sending it always costs one header and removes a failure mode that a future
 * endpoint change would otherwise reintroduce.
 */
export interface TemporalConnectionOptions {
  address: string;
  tls?: boolean;
  apiKey?: string;
  metadata?: Record<string, string>;
}

/**
 * The decision itself, taking its three inputs as arguments rather than reading
 * the module's constants, so it is testable without a child process: the
 * constants above are resolved once at import and cannot be re-read per case.
 */
export function resolveTemporalConnection(
  address: string,
  namespace: string,
  apiKey: string,
): TemporalConnectionOptions {
  if (apiKey === '') {
    if (!isLoopbackAddress(address)) {
      throw new Error(
        `TEMPORAL_ADDRESS is ${address}, which is not the local dev server, but TEMPORAL_API_KEY ` +
          'is unset. Set the key in agents/steward/.env, or point the address back at ' +
          'localhost:7233. Connecting to a remote service without credentials fails later with ' +
          'an error that names neither cause.',
      );
    }
    return { address };
  }
  return {
    address,
    tls: true,
    apiKey,
    metadata: { 'temporal-namespace': namespace },
  };
}

/** The live connection options for this process. */
export function temporalConnectionOptions(): TemporalConnectionOptions {
  return resolveTemporalConnection(TEMPORAL_ADDRESS, NAMESPACE, TEMPORAL_API_KEY);
}

export const QUEUE_LIGHT = 'steward-light';
export const QUEUE_HEAVY = 'steward-heavy';

/**
 * The findings gate's queue: `findingWorkflow`, the workflows it starts and
 * their activities. Its own queue on the hosted worker so a verdict write never
 * waits behind a page render on `steward-audit`, whose cap is one.
 */
export const QUEUE_FINDINGS = 'steward-findings';

/**
 * `watchFinding`'s own queue (stage 4): a finding run on a site with no fixer
 * measures production here, about once a day per approved finding. A queue of
 * its own, capped at {@link HOSTED_FINDINGS_WATCH_ACTIVITY_CONCURRENCY}, so a
 * burst of watchers can never hold the findings queue's slots, which a verdict
 * write and a fix's waits need. No workflow bundle: `findingWorkflow` runs on
 * `steward-findings` and schedules the activity here.
 */
export const QUEUE_FINDINGS_WATCH = 'steward-findings-watch';

/**
 * `runFindingChecks`' own queue (STW-716): the findings workflows schedule
 * their browser checks here, the preview test and the verdict measurement in
 * `findingWorkflow`, the verify in `verifyFindingWorkflow` and the daily
 * recheck in `recheckFindingsWorkflow`. A check can run Chromium for up to 15
 * minutes, so a queue of its own, capped at
 * {@link HOSTED_FINDINGS_CHECKS_ACTIVITY_CONCURRENCY}, keeps checks off the
 * findings queue's slots, which a verdict write needs. Not the watch queue:
 * a burst of daily watchers must not delay a fix's verify. No workflow bundle.
 *
 * `steward-findings` still registers `runFindingChecks`: an activity keeps the
 * queue it was scheduled on for every retry, so a check scheduled before the
 * deploy completes there. The task queue is an option of the schedule command,
 * which replay does not compare (determinism rule 12), so the move needs no
 * `patched` marker.
 */
export const QUEUE_FINDINGS_CHECKS = 'steward-findings-checks';

/**
 * The fix queue (STW-756): `fixWork` alone, one at a time, on the hosted
 * worker. No workflow bundle: `fixAttemptWorkflow` runs on `steward-findings`
 * and schedules Work here, so a fix that runs for many minutes never holds a
 * findings slot. Publish runs on `steward-findings`.
 */
export const QUEUE_FIX = 'steward-fix';

/**
 * The agent-readiness audit's own queue (always-on-audit-worker card).
 *
 * The split is by **locality**, which is what task queues are for. `reviewPost`
 * reads drafts out of the working copy and applies patches to local files, and
 * the scorecard's publish leg drives git in a local worktree, so their workers
 * have to be where those files are — they stay on `steward-light` and
 * `steward-heavy`. `auditSiteWorkflow` touches nothing local: it fetches a
 * stranger's origin and renders a stranger's pages. Putting it on a queue of its
 * own is what lets one hosted worker poll that queue alone, so a deep audit
 * finishes without Matt's desktop being on.
 *
 * A Chrome-capable image is therefore this queue's requirement, not the light
 * queue's, and the hosted worker's set of registered activities is exactly the
 * ones `workflows/audit-site.ts` names.
 */
export { AUDIT_TASK_QUEUE as QUEUE_AUDIT } from './lib/agent-audit/deep-contract.js';

/**
 * The fast tier's queue, re-exported from the same contract for the same reason.
 *
 * A second queue rather than a second concurrency setting on the first: the
 * audit queue's cap is worker-wide (see `HOSTED_ACTIVITY_CONCURRENCY` below), so
 * the only way a public, synchronous tool stops waiting behind a page render is
 * a queue whose worker never renders one.
 */
export { AUDIT_FAST_TASK_QUEUE as QUEUE_AUDIT_FAST } from './lib/agent-audit/deep-contract.js';
import { AUDIT_FAST_TASK_QUEUE, AUDIT_TASK_QUEUE } from './lib/agent-audit/deep-contract.js';

/**
 * The queues a local worker polls. On Temporal Cloud the hosted worker owns the
 * two audit queues, so the local machine polls only the local-file ones: a second poller
 * runs old code after every audit merge until it restarts. Against the local dev
 * server no hosted worker exists, so the local machine keeps all four. Pure so a test
 * can pin both cases; the module constant below resolves it once.
 */
export function localWorkerQueues(isCloud: boolean): readonly string[] {
  return isCloud ? [QUEUE_LIGHT, QUEUE_HEAVY] : [QUEUE_LIGHT, QUEUE_HEAVY, AUDIT_TASK_QUEUE, AUDIT_FAST_TASK_QUEUE];
}

/** The queues the local worker (`src/worker.ts`) serves. `steward up` prints this list and the worker creates one `Worker` per entry. */
export const LOCAL_WORKER_QUEUES: readonly string[] = localWorkerQueues(IS_TEMPORAL_CLOUD);

/**
 * How many activities the **hosted** worker runs at once. One, and it is a
 * correctness rule rather than a tuning preference.
 *
 * Lighthouse is not safe to run twice in one Node process: `marky`, the timing
 * library `lighthouse-logger` uses, keys its marks off Node's *global*
 * `performance.mark`/`measure` namespace, so two concurrent runs corrupt each
 * other's marks. That failed 100% of render activities at concurrency 2 in Phase
 * 1.5/1.6, and `scorecard-audit.ts`'s `AUDIT_CONCURRENCY` docblock is where the
 * evidence lives. That constant serialises the pages *inside one workflow*;
 * nothing serialised anything *across* workflows until this option existed, so
 * two workflows could do what one workflow is forbidden to do. Measured twice on
 * 2026-08-15 while verifying the public deep tier: two deep audits started
 * seconds apart through `/mcp` both rendered at once.
 *
 * **The accepted cost.** This is a worker-wide cap, so every activity on
 * `steward-audit` serialises — one run's cheap fetch checks can wait behind
 * another run's 90-second page render. That wait is honest to callers rather
 * than hidden: `get_audit` answers `queued: true` with a queue position for a run
 * nothing has picked up (`src/lib/mcp-temporal.mjs`), which is exactly this
 * state. Per-activity-type limits or a browser-only queue stay out until queue
 * depth argues for them, which is also the signal for a second replica.
 *
 * Not env-configurable on purpose. An operator raising this from a dashboard
 * field would not be tuning throughput, they would be turning the render
 * activities off, and the failure reads as a wedged Chrome rather than as a
 * setting.
 *
 * Only the hosted worker sets it. `worker.ts` on the local machine is unchanged and
 * operator-attended; its cross-workflow contention is pre-existing and out of
 * scope here.
 */
export const HOSTED_ACTIVITY_CONCURRENCY = 1;

/**
 * How many activities the hosted worker's **fast** queue runs at once. Four.
 *
 * A throughput number rather than a correctness rule, which is the whole
 * difference between this constant and the one above. `auditSiteFast` launches
 * no browser, so nothing about it is unsafe to run twice in a process; it is a
 * dozen HTTP round trips that spend almost all of their time waiting on
 * somebody else's origin. The queue exists because the public `audit_site` tool
 * is synchronous and a caller holds the call open, so the number is sized
 * against callers arriving at once rather than against the work: four means
 * three other people's audits do not delay the fourth.
 *
 * Bounded rather than left at the SDK's default of 100 because this is the same
 * container that holds a Lighthouse run's memory, and an unbounded fan-in on a
 * public endpoint is a way to reach the memory limit that the endpoint's own
 * rate limiter would never show up in.
 */
export const HOSTED_FAST_ACTIVITY_CONCURRENCY = 4;

/**
 * How many activities the hosted worker's **findings** queue runs at once. Ten.
 *
 * What runs here launches no browser: GitHub API calls against the findings
 * repository, the fix issue and the fix PR, including the lifecycle's merge,
 * preview and deploy waits; Temporal calls through the worker's own client;
 * and the fix log entry's model draft (`draftFixLogEntry`, up to 5 minutes an
 * attempt, little memory). The browser checks run on
 * {@link QUEUE_FINDINGS_CHECKS} with a cap of their own, so ten slots let a
 * verdict write through while drafts and waits hold others. The only
 * `runFindingChecks` left here is one scheduled before that queue existed.
 * Bounded rather than the SDK's 100 for the same reason the fast queue is:
 * this container also holds a Lighthouse run's memory.
 */
export const HOSTED_FINDINGS_ACTIVITY_CONCURRENCY = 10;

/**
 * How many browser checks the hosted worker's checks queue runs at once. Two:
 * the number the findings queue allowed before the checks left it, so the
 * container's worst case for Chromium does not grow.
 */
export const HOSTED_FINDINGS_CHECKS_ACTIVITY_CONCURRENCY = 2;

/**
 * How many `watchFinding` attempts the hosted worker runs at once. One: each
 * can launch Chromium, and the attempts are bunched at one daily window, so one
 * slot keeps a burst from holding the container's memory, and the queue's
 * backlog is the jitter.
 */
export const HOSTED_FINDINGS_WATCH_ACTIVITY_CONCURRENCY = 1;

/**
 * How many fixes the hosted worker runs at once. One: the clone, its install
 * and its checks share one directory and one `fixer` user, and Work's cleanup
 * stops every `fixer` process. The cap is what makes that cleanup safe
 * (card STW-756, point 2).
 */
export const HOSTED_FIX_ACTIVITY_CONCURRENCY = 1;

/**
 * The exact line the worker logs once both queues are polling. `steward up`
 * health-gates on this string (lib/stack.ts), so the worker and the stack share
 * this one constant — a reworded log line can no longer silently break startup.
 */
export const WORKER_READY_LOG = 'steward worker polling';

/**
 * The review archive — a dataset, not a scratch directory. Overridable so tests
 * that archive reports write into a temp dir instead of contaminating the real
 * one (Phase 1c: `reviews/archive-test/` was showing up as untracked junk in the
 * dataset after every test run). Production never sets this.
 */
export const REVIEWS_DIR = process.env.STEWARD_REVIEWS_DIR
  ? path.resolve(process.env.STEWARD_REVIEWS_DIR)
  : path.join(STEWARD_DIR, 'reviews');

/**
 * Where a review of an **unpublished** post is archived: gitignored, and never
 * one `git add -A` from public history.
 *
 * A review file quotes the post line by line — `excerpt` fields, the Vale hits,
 * the editorial critique. For a `draft: true` post that is unpublished writing
 * plus its criticism, and committing it publishes both before the author chose
 * to. Git history has the same property the site's draft rules already respect
 * for RSS: what is pushed cannot be recalled.
 *
 * So the archive is split by the post's own draft flag rather than by anything
 * about the review (`archiveReport`, and {@link REVIEWS_DIR} for the published
 * half). A held review moves into the public dataset when the post ships —
 * `promoteReviews` in `lib/promote-reviews.ts`, run by `steward cleanup` and by
 * `steward promote-reviews`.
 *
 * Derived from `REVIEWS_DIR` rather than given its own env var, so the one
 * `STEWARD_REVIEWS_DIR` override tests already use redirects **both** halves of
 * the archive into the temp directory. A test that redirected only one of them
 * would write real draft reviews into the real holding path. Derived from the
 * basename, not just the parent, so two tests with different temp roots do not
 * share a holding directory.
 *
 * Production: `agents/steward/.reviews-drafts/`.
 */
export const DRAFT_REVIEWS_DIR = path.join(
  path.dirname(REVIEWS_DIR),
  `.${path.basename(REVIEWS_DIR)}-drafts`,
);

/**
 * Where full per-run Scorecard records (including per-page raw scores) are
 * archived (spec §5.2) — a sibling of the review archive, same dataset
 * convention: committed on purpose, not scratch (spec §11).
 *
 * Repo-relative with forward slashes, because `archiveScorecardRun` commits
 * against it through the GitHub API rather than writing to a local checkout.
 */
export const SCORECARD_ARCHIVE_REL = 'agents/steward/reviews/_scorecard';

/**
 * The branch `archiveScorecardRun` appends to.
 *
 * Since STW-614 (2026-11-15) a run that publishes commits its archive record in
 * its own pull request, which Steward merges, and does not touch this branch.
 * The branch is the route for the runs that open no run-log pull request: a
 * manual no-op, a night where every page failed, and a mixed-Lighthouse-version
 * night. One branch and one PR for those, so they have somewhere to accumulate.
 * Matt merges or closes that PR; Steward does not merge it.
 *
 * The name outlives any one branch. Merging the archive PR deletes the branch,
 * because that is this repository's setting, so `archiveScorecardRun` calls
 * `ensureBranch` every run and recreates it off the default branch when it
 * finds it gone. The records do not go with it: they merged to the default
 * branch, which is where the fresh branch starts.
 */
export const SCORECARD_ARCHIVE_BRANCH = 'steward/scorecard-archive';

/**
 * Where `steward audit-url` writes its two artifacts by default.
 *
 * Under `.cache/`, which is gitignored — deliberately **not** a sibling of
 * `reviews/_scorecard/`, which is committed. The scorecard is this site's own
 * conformance record and belongs in the repo; an audit of somebody else's site
 * is a report about a third party, and a default that quietly stages it for
 * commit is the wrong default. Pass `--json`/`--out` to put one anywhere.
 */
export const AUDIT_OUT_DIR = path.join(STEWARD_DIR, '.cache', 'audits');

/**
 * The shared spelling dictionary, at the REPO ROOT — not under `agents/steward`.
 *
 * One file, two consumers: this activity and the site's `npm run spellcheck`
 * (which reaches it via `import` in `cspell.json`). It moved out of Steward's
 * workspace in Phase 2 Part A, when the publish leg made a divergence between
 * the two dictionaries able to publish a post the site's own CI marks red.
 *
 * **Read directly, not via `import:`.** `readConfigFile` does NOT resolve
 * cspell's `import` key — a config that imports its wordlist comes back with
 * `words: undefined`. Pointing this at a thin config that imports the shared
 * file would empty Steward's dictionary. Verified empirically; it is why
 * the shared file holds the words inline and this constant names it directly.
 *
 * Overridable for the same reason as REVIEWS_DIR above, and one more: `node
 * --test` runs test *files* in parallel processes, so `dictionary.test.ts`
 * writing this file raced `cspell.test.ts` reading it, and the reader caught it
 * mid-write with an empty wordlist (card: cspell-test-isolation-flake). The
 * writing tests point this at a temp copy instead. Production never sets it.
 */
export const CSPELL_CONFIG = process.env.STEWARD_CSPELL_CONFIG
  ? path.resolve(process.env.STEWARD_CSPELL_CONFIG)
  : path.join(REPO_ROOT, 'cspell.shared.yaml');
export const RUBRICS_DIR = path.join(STEWARD_DIR, 'src', 'rubrics');

/**
 * Where a workflow deep-link points. Both UIs take the same
 * `/namespaces/<ns>/workflows/<id>` path, so only the origin moves — a link
 * built against the wrong one is a 404 rather than a wrong workflow.
 */
export const WEB_UI = IS_TEMPORAL_CLOUD ? 'https://cloud.temporal.io' : 'http://localhost:8233';

/**
 * Phase gates (spec §12). Every incomplete surface is off, so each phase ships
 * in a working state rather than a half-wired one.
 */
export const ENABLE_AI_TELLS = false;
/**
 * The deterministic tell citations (§8.6b) — the free half of what
 * `ENABLE_AI_TELLS` used to gate as one lump.
 *
 * **On, and reachable with no flag.** The counters are code, cost nothing, and
 * cite the line they fired on, so a wrong one is disproved in two seconds. The
 * composite `aiLikenessScore` is the part that failed validation (§9.2), and it
 * stays behind `--ai-tells` with the warning attached to it. Keeping one switch
 * over both is what created the deadlock the re-validation has sat in since
 * 2026-07-21: it needs archived corpus data and the switch produced none.
 *
 * Resolved by the CLI into the workflow **input**, never read in the workflow —
 * design rule 10. It decides whether an activity runs.
 */
export const ENABLE_TELL_CITATIONS = true;
export const ENABLE_BUILD_AUDIT = true;
/**
 * The worked-alternatives pass over Vale's E-Prime instances (§8.6).
 *
 * **On by default, and deliberately not gated behind `--ai-tells`.** That flag
 * guards a scorer whose pre-registered validation study failed; this is a
 * different feature with a different purpose, and tying them together would make
 * turning one off turn the other off too.
 *
 * Off costs nothing to reach for: a post with no E-Prime findings skips the pass
 * without an API call regardless of this constant, so this exists for the case
 * where the pass itself turns out to be unwanted rather than as a cost control.
 *
 * Resolved by the CLI into the workflow **input**, never read in the workflow —
 * design rule 10. It decides whether an activity runs, so flipping it here must
 * not rewrite the past for a review that is still parked.
 */
export const ENABLE_EPRIME_ALTERNATIVES = true;
/**
 * Phase 2. Resolved by the CLI into the `approve` **signal payload**, not into
 * the workflow input — the publish decision is consumed after the durable wait,
 * so for an already-parked review the input is immutable and the decision has
 * not yet been made. See the `approve` signal's docblock in
 * `workflows/review-post.ts` for the full reasoning.
 */
export const ENABLE_PUBLISH_LEG = process.env.STEWARD_ENABLE_PUBLISH_LEG === 'false' ? false : true;

/**
 * The content collections Steward reviews.
 *
 * `projects` is deliberately absent. It has no `draft` field in
 * `src/content.config.ts` at all, so neither the gate-mode draft refusal nor the
 * `SHOW_DRAFTS` build has any meaning for it — it is out of scope until someone
 * decides what reviewing a project entry would even mean.
 */
export const COLLECTIONS = ['writing', 'changelog'] as const;
export type Collection = (typeof COLLECTIONS)[number];

export function isCollection(v: string): v is Collection {
  return (COLLECTIONS as readonly string[]).includes(v);
}

/**
 * A content slug: lowercase kebab-case, nothing else. Matches every entry in
 * both collections, and Astro's own slug shape.
 */
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * The guard behind `CLAUDE.md`'s promise that the private documents never reach
 * an external API.
 *
 * That guarantee is stated as architectural — "every LLM-bound read resolves
 * through `postRelPath`, which hard-codes the content collections" — but
 * hard-coding the *prefix* is not the same as constraining the *slug*. Nothing
 * validated the slug on the way in, and `path.join` normalises away traversal,
 * so `src/content/writing/` + `../../../steward/steward-spec` resolves to a real
 * private file. `snapshot.ts` reads whatever `postRelPath` returns and
 * `editorial.ts` sends it to Anthropic; a single mistyped or pasted CLI argument
 * was enough to leak the spec, the build log, or a vault note.
 *
 * Validating here rather than at each call site is the point: this is the choke
 * point the guarantee already names, so a future activity that resolves a path
 * the documented way inherits the check instead of having to remember it.
 */
export function assertValidSlug(slug: string): void {
  if (!SLUG_RE.test(slug)) {
    throw new Error(
      `Invalid slug ${JSON.stringify(slug)}. Slugs are lowercase kebab-case ` +
        `(letters, digits, single hyphens) and name an entry inside a content ` +
        `collection — no path separators, no traversal, no extension.`,
    );
  }
}

/** Non-throwing form, for the CLI's own argument checking. */
export function isValidSlug(slug: string): boolean {
  return SLUG_RE.test(slug);
}

/**
 * Where a post lives, given a slug. Repo-relative.
 *
 * The collection name is both the content directory and the URL segment for
 * both current collections (`src/content/writing/` → `/writing/<slug>/`), but
 * that is a coincidence of naming rather than a guarantee, which is why
 * `urlPathFor` exists separately instead of callers reusing this.
 *
 * Throws on a slug that is not a plain content slug — see `assertValidSlug`.
 */
export function postRelPath(slug: string, collection: Collection = 'writing'): string {
  assertValidSlug(slug);
  return `src/content/${collection}/${slug}.md`;
}

/** The site URL path a collection's entry renders at. Trailing slash included. */
export function urlPathFor(slug: string, collection: Collection = 'writing'): string {
  assertValidSlug(slug);
  return `/${collection}/${slug}/`;
}

/**
 * Resolves a `reportPath`/`latestPath` from an archive result back to an absolute
 * path. The counterpart to the relativisation in `archiveReport` — both anchor on
 * `REPO_ROOT` so archives stay readable under a redirected `SITE_DIR`.
 */
export function resolveArchivePath(relPath: string): string {
  return path.resolve(REPO_ROOT, relPath);
}

/**
 * The workflow ID for a review.
 *
 * **`writing` keeps the bare `steward-review-<slug>` form on purpose.** Adding
 * the collection unconditionally would have been tidier, and would also have
 * orphaned every review parked under the old scheme — including the live
 * `steward-review-hello-world` execution this session was written alongside.
 * A workflow ID is not an implementation detail once a workflow is running under
 * it; it is the only handle the CLI has. Non-default collections get the
 * qualified form, so a `changelog` and a `writing` entry sharing a slug cannot
 * collide.
 */
export function workflowIdFor(slug: string, collection: Collection = 'writing'): string {
  return collection === 'writing'
    ? `steward-review-${slug}`
    : `steward-review-${collection}-${slug}`;
}

/**
 * Where the MCP server listens.
 *
 * **Loopback by default, and that is a security property rather than a
 * convenience.** The three SSRF gaps on the stage-2 card are open, so this
 * server is only ever reachable through a tunnel a human started and is watching;
 * binding to `0.0.0.0` would put it on the local network as well, which nothing
 * about the demo needs. Override only with a reason.
 */
export const MCP_HOST = process.env.STEWARD_MCP_HOST ?? '127.0.0.1';
export const MCP_PORT = Number(process.env.STEWARD_MCP_PORT ?? 8765);

/**
 * Extra Host headers the MCP listener answers to, beyond loopback.
 *
 * The listener refuses any other Host, which is what stops a page in the
 * operator's browser from POSTing to the port. A tunnel breaks that on its own:
 * cloudflared forwards the public request's Host, so a tunnel session has to name
 * its hostname here or in `--allow-host`. Comma-separated, hostnames only — the
 * port is not compared.
 */
export const MCP_ALLOWED_HOSTS = (process.env.STEWARD_MCP_ALLOWED_HOSTS ?? '')
  .split(',')
  .map((host) => host.trim())
  .filter(Boolean);

/**
 * Inverse of `workflowIdFor`. Only for read-only tooling that *discovers*
 * workflow IDs from Temporal's visibility store (`steward inbox`, which lists
 * open workflows rather than being told a slug directly) — everywhere else in
 * the CLI goes slug -> id via `workflowIdFor`, never the other way.
 *
 * Assumes no slug for the default `writing` collection begins with another
 * collection's `<collection>-` prefix; true today with `COLLECTIONS =
 * ['writing', 'changelog']` and cheap to revisit if that stops holding.
 */
export function parseWorkflowId(workflowId: string): { slug: string; collection: Collection } {
  const rest = workflowId.replace(/^steward-review-/, '');
  for (const collection of COLLECTIONS) {
    if (collection === 'writing') continue;
    const prefix = `${collection}-`;
    if (rest.startsWith(prefix)) return { slug: rest.slice(prefix.length), collection };
  }
  return { slug: rest, collection: 'writing' };
}
