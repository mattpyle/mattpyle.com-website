import { createHash } from 'node:crypto';
import { ApplicationFailure, CancelledFailure, Context } from '@temporalio/activity';
import { ApplicationFailureCategory } from '@temporalio/common';
import { parseFrontmatter } from '../lib/frontmatter.js';
import { readRepoFile } from '../lib/github-contents.js';
import { authRetryable } from '../lib/github.js';
import { log } from '../lib/logger.js';
import { FINDINGS_BRANCH, findingsIndexPath, siteConfigPath, type Verification } from '../lib/findings.js';
import { vancouverDay } from '../lib/findings-recheck.js';
import { validateVerifyBlock, type CheckRunner, type VerifyCheckResult } from '../lib/verify-checks.js';
import { boundFailure, clipBytes, failureChain, FAILURE_MESSAGE_BYTES, utf8Bytes } from '../lib/bounded-failure.js';
import { siteHosts, writeFindingRecheck, type WriteFindingRecheckInput } from './findings-recheck.js';
import { watchesAfterVerdict } from './findings.js';
import { withHeartbeat } from './heartbeat.js';
import { runFindingChecks } from './verify-finding.js';
import { writeFindingLook, type WriteFindingLookInput } from './findings-look.js';
import { hasRecheckSection, isArgusRunId, resolvedByLook } from '../lib/finding-look.js';

export const WATCH_WINDOW_UTC_MINUTES = 13 * 60 + 20;
export const WATCH_SPREAD_SECONDS = 20 * 60;
export const WATCH_MIN_GAP_MS = 60 * 60 * 1000;
const BRANCH_MOVED_TRIES = 3;

export interface WatchFindingInput {
  repo: string;
  site: string;
  key: string;
  findingPath: string;
}

export type WatchFindingResult =
  | {
      outcome: 'resolved';
      commitSha: string | null;
      rows: VerifyCheckResult[];
      at: string | null;
      look?: string;
    }
  | { outcome: 'decided'; status: string | null }
  | { outcome: 'stopped' };

export function watchOffsetSeconds(key: string): number {
  return createHash('sha256').update(key).digest().readUInt32BE(0) % WATCH_SPREAD_SECONDS;
}

export function watchRetryDelay(nowMs: number, key: string): number {
  const day = new Date(nowMs);
  let at = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()) + WATCH_WINDOW_UTC_MINUTES * 60_000 + watchOffsetSeconds(key) * 1000;
  while (at < nowMs + WATCH_MIN_GAP_MS) at += 24 * 60 * 60 * 1000;
  return at - nowMs;
}

function untilWindow(type: string, message: string, key: string, benign: boolean, now: number): ApplicationFailure {
  return ApplicationFailure.create({
    type,
    message,
    nonRetryable: false,
    nextRetryDelay: watchRetryDelay(now, key),
    ...(benign ? { category: ApplicationFailureCategory.BENIGN } : {}),
  });
}

export interface WatchFindingDeps {
  runner?: Partial<CheckRunner>;
  now?: () => number;
}

export async function watchFinding(input: WatchFindingInput, deps: WatchFindingDeps = {}): Promise<WatchFindingResult> {
  const now = deps.now ?? (() => Date.now());
  return withHeartbeat(`watching ${input.key}`, async () => {
    try {
      return await attempt(input, deps.runner ?? {}, now);
    } catch (err) {
      throw bounded(asRetry(err, input.key, now()), err, input.key);
    }
  });
}

async function attempt(input: WatchFindingInput, runner: Partial<CheckRunner>, now: () => number): Promise<WatchFindingResult> {
  const workflowId = Context.current().info.workflowExecution?.workflowId ?? `finding/${input.site}/${input.key}`;
  const configPath = siteConfigPath(input.site);
  const config = await authRetryable(() => readRepoFile(configPath, FINDINGS_BRANCH, input.repo));
  if (!watchesAfterVerdict(input.site, config?.text ?? null)) {
    log.info({ activity: 'watchFinding', key: input.key }, 'the site no longer watches');
    return { outcome: 'stopped' };
  }
  let hosts;
  try {
    hosts = siteHosts((config as { text: string }).text, configPath);
  } catch (err) {
    throw untilWindow('ChecksUnreadable', `The site config does not read: ${messageOf(err)}`, input.key, false, now());
  }

  const file = await authRetryable(() => readRepoFile(input.findingPath, FINDINGS_BRANCH, input.repo));
  if (!file) return { outcome: 'decided', status: null };
  const data = (parseFrontmatter(file.text).data ?? {}) as Record<string, unknown>;
  const status = typeof data.status === 'string' ? data.status : null;
  if (status === 'resolved' && file.text.includes(workflowId)) {
    return { outcome: 'resolved', commitSha: null, rows: [], at: null };
  }
  const looked = isArgusRunId(data.looked_fixed) ? data.looked_fixed : null;
  if (looked && resolvedByLook(data, looked)) {
    return { outcome: 'resolved', commitSha: null, rows: [], at: null, look: looked };
  }
  if (status !== 'approved' || data.resolved_run) return { outcome: 'decided', status };
  if (looked && hasRecheckSection(file.text, looked)) {
    const written = await lookWrite({
      repo: input.repo,
      site: input.site,
      key: input.key,
      findingPath: input.findingPath,
      indexPath: findingsIndexPath(input.site),
      run: looked,
      by: workflowId,
      via: 'file',
    });
    log.info({ activity: 'watchFinding', key: input.key, look: looked, commit: written.commitSha, by: written.by }, 'resolved by looked_fixed');
    if (written.by === 'elsewhere') return { outcome: 'decided', status: 'resolved' };
    return { outcome: 'resolved', commitSha: written.commitSha, rows: [], at: null, look: looked };
  }

  const raw = data.verify;
  if (raw === undefined || (Array.isArray(raw) && raw.length === 0)) {
    throw untilWindow('NoChecks', `${input.key} has no verify checks; it closes when its file is decided.`, input.key, true, now());
  }
  const { checks, problems } = validateVerifyBlock(raw, hosts.origin, hosts.hosts);
  if (problems.length > 0) {
    throw untilWindow('ChecksUnreadable', `The verify block was refused: ${problems.join('; ')}`, input.key, false, now());
  }

  let run;
  try {
    run = await runFindingChecks({ key: input.key, checks }, runner);
  } catch (err) {
    if (err instanceof ApplicationFailure && err.type === 'VerifyCheckBroken') {
      throw untilWindow('ChecksUnreadable', `A check does not run: ${err.message}`, input.key, false, now());
    }
    throw err;
  }

  if (run.passed) {
    const verification: Verification = { status: 'resolved', at: run.ranAt, workflowId, source: 'finding', rows: run.results };
    const written = await write({ repo: input.repo, site: input.site, key: input.key, verification, by: workflowId });
    log.info({ activity: 'watchFinding', key: input.key, commit: written.commitSha }, 'resolved');
    return { outcome: 'resolved', commitSha: written.commitSha, rows: run.results, at: run.ranAt };
  }
  const day = vancouverDay(run.ranAt);
  await write({ repo: input.repo, site: input.site, key: input.key, liveOn: day, by: workflowId });
  log.info({ activity: 'watchFinding', key: input.key, day, failed: run.results.filter((row) => !row.pass) }, 'still present');
  throw untilWindow('StillPresent', stillPresentMessage(day, run.results), input.key, true, now());
}

async function lookWrite(input: WriteFindingLookInput) {
  for (let tries = 1; ; tries++) {
    try {
      return await writeFindingLook(input);
    } catch (err) {
      if (tries < BRANCH_MOVED_TRIES && err instanceof ApplicationFailure && err.type === 'BranchMoved') continue;
      throw err;
    }
  }
}

async function write(input: WriteFindingRecheckInput) {
  for (let tries = 1; ; tries++) {
    try {
      return await writeFindingRecheck(input);
    } catch (err) {
      if (tries < BRANCH_MOVED_TRIES && err instanceof ApplicationFailure && err.type === 'BranchMoved') continue;
      throw err;
    }
  }
}

function asRetry(err: unknown, key: string, now: number): unknown {
  if (err instanceof CancelledFailure) return err;
  if (!(err instanceof ApplicationFailure) || !err.nonRetryable) return err;
  if (err.type === 'AuthError' || err.type === 'FindingMoved') return ApplicationFailure.create({ type: err.type, message: err.message, nonRetryable: false });
  return untilWindow(err.type ?? 'WatchFailed', err.message, key, false, now);
}

const SHORT_MEASURED_BYTES = 48;
const LIST_HEAD = /^(\d+ of \d+ pass)(?:; failed: [\s\S]*)?$/;

export function stillPresentMessage(day: string, rows: VerifyCheckResult[], budget = FAILURE_MESSAGE_BYTES): string {
  const prefix = `Still present on ${day}: `;
  const parts = rows
    .filter((row) => !row.pass)
    .map((row) => {
      const full = `check ${row.n}: ${row.measured}`;
      const head = Array.isArray(row.url) ? LIST_HEAD.exec(row.measured)?.[1] : undefined;
      return { full, short: `check ${row.n}: ${head ?? clipBytes(row.measured, SHORT_MEASURED_BYTES)}` };
    });
  const shorts = parts.map((part) => part.short);
  let spare = budget - utf8Bytes(prefix + shorts.join('; '));
  const chosen = parts.map((part, i) => {
    if (spare <= 0 || part.full === part.short) return shorts[i];
    const room = utf8Bytes(part.short) + spare;
    const text = utf8Bytes(part.full) <= room ? part.full : clipBytes(part.full, room);
    spare -= utf8Bytes(text) - utf8Bytes(part.short);
    return text;
  });
  return clipBytes(prefix + chosen.join('; '), budget);
}

function bounded(failure: unknown, original: unknown, key: string): unknown {
  if (failure instanceof CancelledFailure || Context.current().cancellationSignal.aborted) return failure;
  const out = boundFailure(failure);
  if (out.category !== ApplicationFailureCategory.BENIGN) {
    log.warn({ activity: 'watchFinding', key, type: out.type, chain: failureChain(original) }, 'watch attempt failed');
  }
  return out;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
