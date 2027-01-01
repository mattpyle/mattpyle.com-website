import { ApplicationFailure } from '@temporalio/activity';
import {
  FIX_LOG_WITHHELD,
  draftFixLogEntry,
  type DraftFixLogEntryResult,
  type DraftUsage,
  type RemovedSentence,
  type ReviewProblem,
  type TokenUsage,
} from './fix-log-draft.js';
import { FINDINGS_BRANCH, findingPath, findingsIndexPath, parseFindingsIndex } from './findings.js';
import { ENTRIES_PATH, entryFile, entryPath, findingFacts } from './fix-log-rules.js';
import { SPELLING_CONFIG_PATH, SPELLING_WORDS_PATH, type SpellingConfig } from './fix-log-spelling.js';
import { parseFrontmatter } from './frontmatter.js';
import type { FixLogSend } from './llm.js';

export const BACKFILL_BRANCH = 'steward/fix-log-backfill';
export const BRIEF_PATH = 'agents/steward/briefs/fix-log.md';
export const FIX_LOG_BASE = 'master';

export interface PullRequestFacts {
  number: number;
  title: string;
  body: string;
  opened: string;
  merged: string | null;
}

export interface BackfillGitHub {
  readFile(repo: string, path: string, ref: string): Promise<string | undefined>;
  listDir(repo: string, dir: string, ref: string): Promise<string[] | undefined>;
  branchSha(repo: string, branch: string): Promise<string | undefined>;
  ensureBranch(repo: string, branch: string, fromSha: string): Promise<void>;
  writeFile(repo: string, input: { path: string; text: string; message: string; branch: string }): Promise<string>;
  pullRequest(repo: string, number: number): Promise<PullRequestFacts>;
  pullRequestDiff(repo: string, number: number): Promise<string>;
  openOrUpdatePr(repo: string, input: { branch: string; base: string; title: string; body: string }): Promise<string>;
}

export interface BackfillOptions {
  siteRepo: string;
  findingsRepo: string;
  site: string;
  dryRun: boolean;
  only?: ReadonlySet<string>;
}

export interface BackfillDeps {
  github: BackfillGitHub;
  send?: FixLogSend;
  review?: FixLogSend;
  print: (line: string) => void;
}

export interface BackfillDrafted {
  key: string;
  slug: string;
  attempts: number;
  reviewRounds: number;
  removed: RemovedSentence[];
  usage: DraftUsage;
  commit?: string;
}

export interface BackfillReport {
  wanted: string[];
  drafted: BackfillDrafted[];
  failed: Array<{ key: string; reason: string; usage?: DraftUsage }>;
  withheld: Array<{ key: string; reason: string; notes: ReviewProblem[]; usage?: DraftUsage }>;
  undecided: string[];
  existing: string[];
  prUrl?: string;
  usage: DraftUsage;
  correctionTurns: number;
  stopped?: string;
  notTried: string[];
}

const LAUNCH_SET = ['resolved', 'reopened'];

interface Candidate {
  key: string;
  text: string;
  pr: PullRequestFacts;
  confirmed: boolean;
}

export async function readSpellingConfig(github: BackfillGitHub, repo: string, ref: string): Promise<SpellingConfig> {
  const read = async (file: string): Promise<string> => {
    const text = await github.readFile(repo, file, ref);
    if (!text) throw ApplicationFailure.nonRetryable(`${file} is not on ${ref} in ${repo}.`, 'FixLogSpellingMissing');
    return text;
  };
  return { config: await read(SPELLING_CONFIG_PATH), words: await read(SPELLING_WORDS_PATH) };
}

export async function readEntries(github: BackfillGitHub, repo: string, refs: string[]) {
  const titles: string[] = [];
  const slugs: string[] = [];
  const files = new Map<string, Set<string>>();
  const read = new Set<string>();
  for (const ref of refs) {
    const names = (await github.listDir(repo, ENTRIES_PATH, ref)) ?? [];
    files.set(ref, new Set(names));
    for (const name of names.filter((n) => n.endsWith('.md'))) {
      if (read.has(name)) continue;
      const text = await github.readFile(repo, `${ENTRIES_PATH}/${name}`, ref);
      if (!text) continue;
      read.add(name);
      const data = parseFrontmatter(text.replace(/\r\n/g, '\n')).data as Record<string, unknown>;
      if (typeof data.title === 'string' && data.title) titles.push(data.title);
      if (typeof data.slug === 'string' && data.slug) slugs.push(data.slug);
    }
  }
  return { titles, slugs, files };
}

const BEFORE_A_FIX = ['proposed', 'rejected', 'approved'];

async function findingKeys(github: BackfillGitHub, repo: string, site: string): Promise<string[]> {
  const index = await github.readFile(repo, findingsIndexPath(site), FINDINGS_BRANCH);
  if (!index) throw new Error(`${findingsIndexPath(site)} is not in ${repo}.`);
  return parseFindingsIndex(index).filter((line) => !BEFORE_A_FIX.includes(line.status)).map((line) => line.key);
}

const tokens = (u: TokenUsage): string => `${u.inputTokens} in, ${u.outputTokens} out`;
const splitTokens = (u: DraftUsage): string => `writer ${tokens(u.writer)}; reviewer ${tokens(u.reviewer)}`;

function addUsage(into: DraftUsage, u: DraftUsage): void {
  for (const side of ['writer', 'reviewer'] as const) {
    into[side].inputTokens += u[side].inputTokens;
    into[side].outputTokens += u[side].outputTokens;
  }
}

export function isCredentialFailure(err: unknown): boolean {
  if (!(err instanceof ApplicationFailure)) return false;
  if (err.type === 'ModelKeyMissing') return true;
  return err.type === 'ModelRequestRefused' && (err.details?.[0] as { status?: number } | undefined)?.status === 401;
}

export const noteText = (s: string): string => s.replace(/\r?\n/g, ' ').replace(/\\/g, '\\\\').replace(/\|/g, '\\|');

function removedSection(drafted: BackfillDrafted[]): string[] {
  const noted = drafted.filter((d) => d.removed.length > 0);
  if (noted.length === 0) return [];
  const lines = ['## Removed sentences', '', 'The reviewer still objected to these after its last round, so Steward removed each whole sentence.', ''];
  for (const d of noted) {
    lines.push(`### \`${entryFile(d.key)}\``, '');
    for (const r of d.removed) lines.push(`1. "${noteText(r.sentence)}" (${noteText(r.rule)}): ${noteText(r.reason)}`);
    lines.push('');
  }
  return lines;
}

function prBody(report: BackfillReport): string {
  return [
    'The fix log entries for merged fixes that had none, drafted by Steward from each finding and its fix pull request, under `agents/steward/briefs/fix-log.md`.',
    '',
    '| Entry | Writer turns | Reviews | Sentences removed | Writer tokens | Reviewer tokens |',
    '| --- | --- | --- | --- | --- | --- |',
    ...report.drafted.map(
      (d) => `| \`${entryFile(d.key)}\` | ${d.attempts} | ${d.reviewRounds} | ${d.removed.length} | ${tokens(d.usage.writer)} | ${tokens(d.usage.reviewer)} |`,
    ),
    '',
    ...removedSection(report.drafted),
    ...(report.undecided.length ? [`Not drafted, the finding not yet resolved: ${report.undecided.join(', ')}.`, ''] : []),
    ...(report.withheld.length
      ? [`Withheld, the reviewer's objections could not be removed: ${report.withheld.map((w) => w.key).join(', ')}.`, '']
      : []),
    ...(report.failed.length ? [`Not drafted, the draft failed: ${report.failed.map((f) => f.key).join(', ')}.`, ''] : []),
    ...(report.stopped ? [`The run stopped early: ${report.stopped}`, ''] : []),
    ...(report.notTried.length ? [`Not tried: ${report.notTried.join(', ')}.`, ''] : []),
    'Read each entry before merging. A correction belongs in the brief as well as the entry.',
  ].join('\n');
}

export async function runFixLogBackfill(options: BackfillOptions, deps: BackfillDeps): Promise<BackfillReport> {
  const { github, print } = deps;
  if (!options.dryRun && !deps.send) throw new Error('A backfill that writes needs the model; pass --dry-run to only list.');

  const report: BackfillReport = {
    wanted: [],
    drafted: [],
    failed: [],
    withheld: [],
    undecided: [],
    existing: [],
    usage: { writer: { inputTokens: 0, outputTokens: 0 }, reviewer: { inputTokens: 0, outputTokens: 0 } },
    correctionTurns: 0,
    notTried: [],
  };

  const brief = await github.readFile(options.siteRepo, BRIEF_PATH, FIX_LOG_BASE);
  if (!brief) throw new Error(`${BRIEF_PATH} is not on ${FIX_LOG_BASE} in ${options.siteRepo}.`);
  const spelling = await readSpellingConfig(github, options.siteRepo, FIX_LOG_BASE);

  const branchHead = await github.branchSha(options.siteRepo, BACKFILL_BRANCH);
  const refs = branchHead ? [BACKFILL_BRANCH, FIX_LOG_BASE] : [FIX_LOG_BASE];
  const entries = await readEntries(github, options.siteRepo, refs);
  const hasEntry = (key: string): boolean => [...entries.files.values()].some((names) => names.has(entryFile(key)));

  const candidates: Candidate[] = [];
  for (const slug of await findingKeys(github, options.findingsRepo, options.site)) {
    const text = await github.readFile(options.findingsRepo, findingPath(options.site, slug), FINDINGS_BRANCH);
    if (!text) continue;
    const facts = findingFacts(text);
    if (!facts) continue;
    if (options.only && !options.only.has(facts.key) && !options.only.has(slug)) continue;
    if (hasEntry(facts.key)) {
      report.existing.push(facts.key);
      continue;
    }
    const pr = await github.pullRequest(options.siteRepo, facts.pr);
    if (!pr.merged) continue;
    if (!LAUNCH_SET.includes(facts.findingStatus)) {
      report.undecided.push(facts.key);
      continue;
    }
    candidates.push({ key: facts.key, text, pr, confirmed: facts.verified !== null });
  }
  const byNumber = (k: string): number => Number(k.slice(3));
  candidates.sort((a, b) => byNumber(a.key) - byNumber(b.key));
  report.undecided.sort((a, b) => byNumber(a) - byNumber(b));
  report.wanted = candidates.map((c) => c.key);

  print(`${candidates.length} merged fix${candidates.length === 1 ? '' : 'es'} with no entry; ${report.existing.length} already have one.`);
  if (report.undecided.length) print(`Skipped, the finding not yet resolved or reopened: ${report.undecided.join(', ')}.`);

  if (options.dryRun) {
    for (const c of candidates) {
      print(`  would draft ${entryPath(c.key)} from PR #${c.pr.number} "${c.pr.title}"${c.confirmed ? ', confirmed on production' : ', not yet confirmed'}`);
    }
    print('Dry run: nothing written, no pull request opened.');
    return report;
  }
  if (candidates.length === 0) return report;

  if (!branchHead) {
    const base = await github.branchSha(options.siteRepo, FIX_LOG_BASE);
    if (!base) throw new Error(`${options.siteRepo} has no ${FIX_LOG_BASE} branch.`);
    await github.ensureBranch(options.siteRepo, BACKFILL_BRANCH, base);
  }

  const taken = { titles: [...entries.titles], slugs: [...entries.slugs] };
  for (const [i, c] of candidates.entries()) {
    let draft: DraftFixLogEntryResult;
    try {
      const diff = await github.pullRequestDiff(options.siteRepo, c.pr.number);
      draft = await draftFixLogEntry(
        { finding: { key: c.key, text: c.text }, pr: { ...c.pr, diff }, brief, spelling, taken },
        { send: deps.send!, ...(deps.review ? { review: deps.review } : {}) },
      );
    } catch (err) {
      const details = err instanceof ApplicationFailure ? (err.details?.[0] as { usage?: DraftUsage; attempts?: number } | undefined) : undefined;
      if (details?.usage) {
        addUsage(report.usage, details.usage);
        report.correctionTurns += (details.attempts ?? 1) - 1;
      }
      const reason = err instanceof Error ? err.message : String(err);
      if (err instanceof ApplicationFailure && err.type === FIX_LOG_WITHHELD) {
        const held = err.details?.[0] as { notes?: ReviewProblem[] } | undefined;
        report.withheld.push({ key: c.key, reason, notes: held?.notes ?? [], ...(details?.usage ? { usage: details.usage } : {}) });
        print(`  ${c.key}: withheld. ${reason}`);
        continue;
      }
      report.failed.push({ key: c.key, reason, ...(details?.usage ? { usage: details.usage } : {}) });
      print(`  ${c.key}: failed. ${reason}`);
      if (isCredentialFailure(err)) {
        report.stopped = `a credential failure on ${c.key}: ${reason}`;
        report.notTried = candidates.slice(i + 1).map((n) => n.key);
        print(`Stopped: a credential failure. Not tried: ${report.notTried.join(', ') || 'none'}.`);
        break;
      }
      continue;
    }
    if (await github.readFile(options.siteRepo, draft.path, BACKFILL_BRANCH)) {
      report.existing.push(c.key);
      print(`  ${c.key}: already on ${BACKFILL_BRANCH}; skipped.`);
      continue;
    }
    const commit = await github.writeFile(options.siteRepo, {
      path: draft.path,
      text: draft.text,
      message: `Fix log: add the entry for ${c.key}`,
      branch: BACKFILL_BRANCH,
    });
    taken.titles.push(draft.title);
    taken.slugs.push(draft.slug);
    report.drafted.push({
      key: c.key,
      slug: draft.slug,
      attempts: draft.attempts,
      reviewRounds: draft.reviewRounds,
      removed: draft.removed,
      usage: draft.usage,
      commit,
    });
    addUsage(report.usage, draft.usage);
    report.correctionTurns += draft.attempts - 1;
    const notes = draft.removed.length ? `, ${draft.removed.length} sentence${draft.removed.length === 1 ? '' : 's'} removed` : '';
    print(
      `  ${c.key}: ${draft.path}, ${draft.attempts} writer turn${draft.attempts === 1 ? '' : 's'}, ${draft.reviewRounds} review${draft.reviewRounds === 1 ? '' : 's'}${notes}, ${splitTokens(draft.usage)} tokens.`,
    );
  }

  print(`Tokens in total: ${splitTokens(report.usage)}. Correction turns: ${report.correctionTurns}.`);
  if (report.drafted.length > 0 || branchHead) {
    report.prUrl = await github.openOrUpdatePr(options.siteRepo, {
      branch: BACKFILL_BRANCH,
      base: FIX_LOG_BASE,
      title: 'Fix log: entries for the merged fixes that had none',
      body: prBody(report),
    });
    print(`Pull request: ${report.prUrl}`);
  }
  return report;
}
