import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ApplicationFailure } from '@temporalio/activity';
import { log } from '../lib/logger.js';
import { parseFrontmatter } from '../lib/frontmatter.js';
import { GITHUB_REPO, SITE_DIR, WORKTREE_DIR, postRelPath, type Collection } from '../config.js';
import { git, worktreeExists } from '../lib/git.js';
import {
  MissingReferenceError,
  resolvePostPayload,
  type PostPayload,
} from '../lib/post-payload.js';
import { withWorktreeLock } from '../lib/worktree-lock.js';
import { gh } from '../lib/github.js';
import type { ReviewReport } from '../lib/report.js';

export interface PublishPostInput {
  report: ReviewReport;
  branchOverride?: string;
  dryRun?: boolean;
}

export interface PublishPostResult {
  branch: string;
  prUrl: string;
  title: string;
  committed: boolean;
}

export interface FlipResult {
  content: string;
  title: string;
  changed: boolean;
  dateAction: 'left' | 'refreshed' | 'added';
}

export function flipDraftFrontmatter(raw: string, todayIso: string): FlipResult {
  const fmMatch = raw.match(/^(---\r?\n)([\s\S]*?)(\r?\n---)/);
  if (!fmMatch) {
    throw ApplicationFailure.nonRetryable(
      'The post has no YAML frontmatter block; refusing to guess at its structure.',
      'MalformedPost',
    );
  }

  const parsed = parseFrontmatter(raw);
  const title = typeof parsed.data.title === 'string' ? parsed.data.title : '';
  if (!title) {
    throw ApplicationFailure.nonRetryable(
      'The post has no `title` in frontmatter; verifyDeploy needs it to assert the page rendered.',
      'MalformedPost',
    );
  }

  const openFence = fmMatch[1];
  const closeFence = fmMatch[3];
  let block = fmMatch[2];
  const original = block;

  block = block.replace(/^([ \t]*draft[ \t]*:[ \t]*)true[ \t]*(\r?)$/m, '$1false$2');

  let dateAction: FlipResult['dateAction'] = 'left';
  const DATE_RE = /^([ \t]*date[ \t]*:[ \t]*)(.+?)[ \t]*(\r?)$/m;
  const dateMatch = block.match(DATE_RE);
  if (!dateMatch) {
    const eol = openFence.includes('\r\n') ? '\r\n' : '\n';
    block = `date: ${todayIso}${eol}${block}`;
    dateAction = 'added';
  } else {
    const existing = new Date(dateMatch[2].replace(/^['"]|['"]$/g, ''));
    const today = new Date(todayIso);
    const ageDays = (today.getTime() - existing.getTime()) / 86_400_000;
    if (Number.isNaN(existing.getTime()) || ageDays > 30) {
      block = block.replace(DATE_RE, `$1${todayIso}$3`);
      dateAction = 'refreshed';
    }
  }

  const content =
    block === original
      ? raw
      : raw.slice(0, fmMatch.index!) +
        openFence +
        block +
        closeFence +
        raw.slice(fmMatch.index! + fmMatch[0].length);

  return { content, title, changed: content !== raw, dateAction };
}

export function buildPrBody(report: ReviewReport, reportPath: string, dryRun: boolean): string {
  const counts = report.passes
    .map((p) => `| \`${p.pass}\` | ${p.verdict} | ${p.findings.length} |`)
    .join('\n');

  const lines: string[] = [];
  if (dryRun) {
    lines.push(
      "> **DRY RUN — do not merge.** This PR exists to verify Steward's publish mechanics and will be closed.",
      '',
    );
  }
  lines.push(
    `**Verdict: ${report.overall.toUpperCase()}** — approved by ${report.human.decision === 'approved_force' ? 'the author with `--force`' : 'the author'}.`,
    '',
    report.summary,
    '',
    '| Pass | Verdict | Findings |',
    '|---|---|---|',
    counts,
    '',
    `Content pinned at \`${report.contentSha256.slice(0, 12)}\`. Full report: \`${reportPath}\`.`,
    '',
    '---',
    '',
    '*Opened by Steward. Steward never merges — that is deliberately a human act.*',
  );
  return lines.join('\n');
}

export async function writeAndStagePayload(args: {
  siteDir: string;
  worktreeDir: string;
  payload: PostPayload;
  postContent: string;
}): Promise<string[]> {
  const { siteDir, worktreeDir, payload, postContent } = args;

  for (const rel of payload.files) {
    const dest = path.join(worktreeDir, rel);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    if (rel === payload.post) await fs.writeFile(dest, postContent, 'utf8');
    else await fs.copyFile(path.join(siteDir, rel), dest);
  }

  const paths = payload.files;
  await git(worktreeDir, ['add', '--', ...paths]);
  const porcelain = await git(worktreeDir, ['status', '--porcelain', '--', ...paths]);
  return porcelain
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const rest = line.slice(line.indexOf(' ') + 1).trim().replace(/^"|"$/g, '');
      const arrow = rest.lastIndexOf(' -> ');
      return arrow === -1 ? rest : rest.slice(arrow + 4);
    });
}

export async function publishPost(input: PublishPostInput): Promise<PublishPostResult> {
  const { report } = input;
  const collection = (report.collection ?? 'writing') as Collection;
  const relPath = postRelPath(report.slug, collection);
  const absPath = path.join(SITE_DIR, relPath);
  const branch = input.branchOverride ?? `steward/publish-${report.slug}`;

  let raw: string;
  try {
    raw = await fs.readFile(absPath, 'utf8');
  } catch {
    throw ApplicationFailure.nonRetryable(
      `${relPath} does not exist in the primary checkout. The reviewed post is gone.`,
      'PostMissing',
    );
  }
  const actualHash = createHash('sha256').update(Buffer.from(raw, 'utf8')).digest('hex');
  if (actualHash !== report.contentSha256) {
    throw ApplicationFailure.nonRetryable(
      `Refusing to publish: ${relPath} has changed since it was reviewed ` +
        `(reviewed ${report.contentSha256.slice(0, 12)}, on disk ${actualHash.slice(0, 12)}). ` +
        `Send \`rereview\` and approve the new report.`,
      'ContentHashMismatch',
    );
  }

  const repoInfo = await gh(`/repos/${GITHUB_REPO}`);
  const base: string = repoInfo.default_branch;

  await git(SITE_DIR, ['fetch', 'origin', base]);

  let payload;
  try {
    payload = await resolvePostPayload(SITE_DIR, relPath, { compareRef: `origin/${base}` });
  } catch (err) {
    if (err instanceof MissingReferenceError) {
      throw ApplicationFailure.nonRetryable(err.message, 'MissingReference');
    }
    throw err;
  }
  log.info(
    { activity: 'publishPost', slug: report.slug, files: payload.files },
    'resolved the post payload',
  );

  const { flipped, committed } = await withWorktreeLock(
    `publishPost:${report.slug}`,
    async () => {
      if (!(await worktreeExists(SITE_DIR, WORKTREE_DIR))) {
        await git(SITE_DIR, ['worktree', 'add', '--detach', WORKTREE_DIR, `origin/${base}`]);
      }
      await git(WORKTREE_DIR, ['fetch', 'origin', base]);
      await git(WORKTREE_DIR, ['checkout', '-B', branch, `origin/${base}`]);
      await git(WORKTREE_DIR, ['clean', '-fd', '-e', 'node_modules', '-e', 'dist']);

      const today = new Date().toISOString().slice(0, 10);
      const flipped = flipDraftFrontmatter(raw, today);
      const staged = await writeAndStagePayload({
        siteDir: SITE_DIR,
        worktreeDir: WORKTREE_DIR,
        payload,
        postContent: flipped.content,
      });

      let committed = false;
      if (staged.length > 0) {
        await git(WORKTREE_DIR, ['commit', '-m', `chore(steward): publish ${report.slug}`]);
        committed = true;
      } else {
        log.info(
          { activity: 'publishPost', slug: report.slug, branch },
          'nothing to commit — base already carries the published post',
        );
      }
      await git(WORKTREE_DIR, ['push', '--force-with-lease', '-u', 'origin', branch]);

      await git(WORKTREE_DIR, ['checkout', '--detach']).catch(() => {});

      return { flipped, committed };
    },
  );

  const owner = GITHUB_REPO.split('/')[0];
  const reportPath = `agents/steward/reviews/${collection}/${report.slug}/${report.contentSha256.slice(0, 12)}.json`;
  const body = buildPrBody(report, reportPath, input.dryRun === true);
  const title = `${input.dryRun ? '[dry run] ' : ''}Publish: ${flipped.title}`;

  const existing = await gh(
    `/repos/${GITHUB_REPO}/pulls?head=${encodeURIComponent(`${owner}:${branch}`)}&state=open`,
  );

  let prUrl: string;
  if (Array.isArray(existing) && existing.length > 0) {
    const updated = await gh(`/repos/${GITHUB_REPO}/pulls/${existing[0].number}`, {
      method: 'PATCH',
      body: JSON.stringify({ title, body }),
    });
    prUrl = updated.html_url;
    log.info({ activity: 'publishPost', slug: report.slug, prUrl }, 'updated existing PR');
  } else {
    const created = await gh(`/repos/${GITHUB_REPO}/pulls`, {
      method: 'POST',
      body: JSON.stringify({ title, body, head: branch, base, draft: input.dryRun === true }),
    });
    prUrl = created.html_url;
    log.info({ activity: 'publishPost', slug: report.slug, prUrl }, 'opened PR');
  }

  return { branch, prUrl, title: flipped.title, committed };
}

export type PrChecksState = 'passing' | 'pending' | 'failing';

export interface PrChecksResult {
  state: PrChecksState;
  failing: string[];
  pending: string[];
}

export async function checkPrChecks(branch: string): Promise<PrChecksResult> {
  try {
    const ref = await gh(`/repos/${GITHUB_REPO}/commits/${encodeURIComponent(branch)}`);
    const sha = ref?.sha;
    if (!sha) return { state: 'pending', failing: [], pending: [] };

    const runs = await gh(`/repos/${GITHUB_REPO}/commits/${sha}/check-runs?per_page=100`);
    const list: Array<{ name: string; status: string; conclusion: string | null }> =
      runs?.check_runs ?? [];

    if (list.length === 0) return { state: 'pending', failing: [], pending: [] };

    const FAIL = new Set(['failure', 'timed_out', 'cancelled', 'action_required']);
    const failing = list.filter((r) => r.conclusion && FAIL.has(r.conclusion)).map((r) => r.name);
    const pending = list.filter((r) => r.status !== 'completed').map((r) => r.name);

    if (failing.length > 0) return { state: 'failing', failing, pending };
    if (pending.length > 0) return { state: 'pending', failing: [], pending };
    return { state: 'passing', failing: [], pending: [] };
  } catch (err) {
    log.warn({ activity: 'checkPrChecks', err: String(err) }, 'could not read PR checks');
    return { state: 'pending', failing: [], pending: [] };
  }
}
