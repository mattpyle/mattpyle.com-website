import path from 'node:path';
import fs from 'node:fs/promises';
import { Context, CancelledFailure } from '@temporalio/activity';
import {
  REPO_ROOT,
  STEWARD_DIR,
  WORKTREE_DIR,
  postRelPath,
  urlPathFor,
  type Collection,
} from '../config.js';
import { syncWorktree, needsInstall, recordInstall } from '../lib/git.js';
import { withWorktreeLock } from '../lib/worktree-lock.js';
import { runCancellable } from '../lib/proc.js';
import { serveStatic, type StaticServer } from '../lib/serve.js';
import { auditUrl } from '../lib/audit-engine.js';
import {
  axeFindings,
  lighthouseFindings,
  overallVerdict,
  isExpectedDraftSeoPenalty,
} from '../lib/audit-map.js';
import type { Finding, PassResult } from '../lib/report.js';
import { log } from '../lib/logger.js';

export function npmCommand(args: string[]): { binary: string; args: string[] } {
  if (process.platform !== 'win32') return { binary: 'npm', args };
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  return { binary: process.execPath, args: [npmCli, ...args] };
}
const INSTALL_STATE = path.join(STEWARD_DIR, '.cache', 'worktree-install.json');


const DOC_ROOT = path.join('dist', 'client');

export async function buildAndAuditDraft(
  slug: string,
  collection: Collection = 'writing',
): Promise<PassResult> {
  const ctx = Context.current();
  const startedAt = new Date().toISOString();
  const started = Date.now();
  const file = postRelPath(slug, collection);
  const signal = ctx.cancellationSignal;

  let server: StaticServer | undefined;

  let phase = 'starting';
  const pump = setInterval(() => ctx.heartbeat(phase), 5_000);
  const step = (name: string) => {
    phase = name;
    ctx.heartbeat(name);
  };

  try {
    await sweepStaleProfiles();

    step('waiting for the worktree lock');
    return await withWorktreeLock(`buildAndAuditDraft:${slug}`, async (): Promise<PassResult> => {
      step('syncing worktree');
      const sync = await syncWorktree(REPO_ROOT, WORKTREE_DIR, file);
      log.info({ slug, sha: sync.sha, created: sync.created }, 'worktree synced');

      step('checking dependencies');
      const install = await needsInstall(WORKTREE_DIR, INSTALL_STATE);
      if (install.needed) {
        step('npm ci');
        const ci = npmCommand(['ci']);
        const res = await runCancellable(ci.binary, ci.args, { cwd: WORKTREE_DIR, signal });
        if (res.exitCode !== 0) {
          throw new Error(`npm ci failed (exit ${res.exitCode}):\n${res.stderr.slice(-4000)}`);
        }
        await recordInstall(INSTALL_STATE, install.hash);
      }

      step('building (SHOW_DRAFTS=true)');
      const buildStarted = Date.now();
      const runBuild = npmCommand(['run', 'build']);
      const build = await runCancellable(runBuild.binary, runBuild.args, {
        cwd: WORKTREE_DIR,
        env: { SHOW_DRAFTS: 'true' },
        signal,
      });
      if (build.exitCode !== 0) {
        throw new Error(`SHOW_DRAFTS build failed (exit ${build.exitCode}):\n${build.stderr.slice(-4000)}`);
      }
      const buildMs = Date.now() - buildStarted;

      const urlPath = urlPathFor(slug, collection);
      const pageDir = path.join(WORKTREE_DIR, DOC_ROOT, collection, slug);
      try {
        await fs.stat(path.join(pageDir, 'index.html'));
      } catch {
        throw new Error(
          `Build succeeded but ${DOC_ROOT}${urlPath}index.html was not emitted. ` +
            `Is the ${collection} entry present, and (in gate mode) draft:true with SHOW_DRAFTS honoured?`,
        );
      }

      step('starting static server');
      server = await serveStatic(path.join(WORKTREE_DIR, DOC_ROOT));
      const url = `${server.origin}${urlPath}`;

      step('running axe + Lighthouse');
      const raw = await auditUrl(url, signal);

      step('mapping results');
      const findings: Finding[] = [
        ...axeFindings(raw.axeViolations, file, url),
        ...lighthouseFindings(raw.scores, file, url, {
          suppressSeo: isExpectedDraftSeoPenalty(raw.lhr),
        }),
      ];

      return {
        pass: 'build_audit',
        verdict: overallVerdict(findings),
        findings,
        startedAt,
        durationMs: Date.now() - started,
        metrics: {
          url: raw.url,
          scores: raw.scores,
          agenticChecks: raw.agenticChecks,
          failedAudits: raw.failedAudits,
          axeViolations: raw.axeViolations.length,
          axeFiltered: raw.axeFiltered,
          buildMs,
          axeMs: raw.durations.axeMs,
          lighthouseMs: raw.durations.lighthouseMs,
          worktreeSha: sync.sha,
          npmCi: install.needed,
        },
      };
    });
  } catch (err) {
    if (err instanceof CancelledFailure) {
      log.warn({ slug }, 'build audit cancelled; tearing down children');
    }
    throw err;
  } finally {
    clearInterval(pump);
    await server?.close().catch(() => {});
  }
}

const CACHE_DIR = path.join(STEWARD_DIR, '.cache');

async function sweepStaleProfiles(): Promise<void> {
  let entries: string[];
  try {
    entries = await fs.readdir(CACHE_DIR);
  } catch {
    return;
  }
  await Promise.all(
    entries
      .filter((name) => name.startsWith('chrome-'))
      .map((name) => fs.rm(path.join(CACHE_DIR, name), { recursive: true, force: true }).catch(() => {})),
  );
}
