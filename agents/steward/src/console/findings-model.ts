import type { QueryDefinition } from '@temporalio/common';
import { parseFrontmatter } from '../lib/frontmatter.js';
import {
  findingPath,
  findingWorkflowId,
  findingsIndexPath,
  fixPrUrl,
  isFindingSlug,
  parseFindingsIndex,
  parseVerificationSection,
  siteConfigPath,
  type ParsedVerification,
} from '../lib/findings.js';
import { buildEvents, type FindingEvent } from './finding-events.js';
import { renderFindingBody, type FindingSection } from './finding-markdown.js';
import { siteAutoFix, siteStopAfter } from '../activities/findings.js';
import { fixOffered, verifyOffered } from '../lib/finding-actions.js';
import { fixRefusal, parkTakesFix, parseFindingBody, parsePrUrl, type FindingPark } from '../lib/findings.js';
import { dispatchWorkflowId, waitingSlotLine, type DispatchState } from '../lib/fix-dispatch.js';
import { findingStateQuery, type FindingState } from '../workflows/finding.js';
import { dispatchStateQuery } from '../workflows/fix-dispatch.js';

export const STATE_QUERIED_STATUSES = ['approved', 'fixing', 'reopened', 'resolved', 'rejected'] as const;

export type RowGroup = 'verdict' | 'flight' | 'done' | 'other';

export function rowGroup(status: string): RowGroup {
  if (status === 'proposed' || status === 'reopened') return 'verdict';
  if (status === 'approved' || status === 'fixing') return 'flight';
  if (status === 'resolved' || status === 'rejected') return 'done';
  return 'other';
}

export interface FindingRunView {
  open: boolean;
  since: string | null;
  step: string | null;
  queried: boolean;
  queryError: string | null;
  prUrl: string | null;
  issueUrl: string | null;
  previewResult: string | null;
  lastFixError: string | null;
  slotLine: string | null;
  parked?: FindingPark | null;
  waitNote?: string | null;
}

export function parkHoldLine(run: Pick<FindingRunView, 'open' | 'step' | 'parked' | 'waitNote'>): string | null {
  if (!run.open) return null;
  if (run.step === 'parked' && run.parked) {
    const where =
      run.parked.stage === 'verdict'
        ? 'Parked before its verdict was written'
        : run.parked.stage === 'settings'
          ? "Parked at the site's settings read"
          : run.parked.stage === 'fix'
            ? run.parked.kind === 'fix-recut-cap'
              ? 'Parked at its fix attempt, whose conflicting pull request was closed and not re-cut'
              : 'Parked at its fix attempt, which ended with no pull request'
            : `Parked at ${run.parked.stage}`;
    return `${where}: ${run.parked.reason} ${run.parked.moves}`;
  }
  if (run.waitNote) return `Waiting past its bound: ${run.waitNote}`;
  return null;
}

export interface FindingRow {
  site: string;
  key: string;
  status: string;
  fileStatus: string | null;
  kind: string;
  type: string | null;
  title: string;
  titleShort: string | null;
  summary: string | null;
  keyShort: string | null;
  reason: string;
  priority: string | null;
  verdictAt: string | null;
  verdictSource: string | null;
  opened: string | null;
  index: number;
  prUrl: string | null;
  fileMissing: boolean;
  run: FindingRunView;
  verification: ParsedVerification | null;
  drift: string[];
  quietReason: string | null;
  holdLine: string | null;
  body: string;
  sections: FindingSection[];
  events: FindingEvent[];
  actions: { fix: boolean; verify: boolean };
}

export interface SiteSection {
  site: string;
  rows: FindingRow[];
  counts: Record<string, number>;
  openRuns: number;
  orphanRuns: string[];
}

export interface FailedVerifyRun {
  workflowId: string;
  site: string;
  key: string;
  status: string;
  closeTime: string | null;
}

export interface FindingsModel {
  generatedAt: string;
  repo: string;
  sites: SiteSection[];
  failedVerifies: FailedVerifyRun[];
  cost: { treeCalls: number; blobReads: number; stateQueries: number; dispatcherQueries: number };
}

export interface DriftContext {
  stopAfter?: string | null;
}

export const QUIET_NO_FIXER = 'no fixer for this site';

export const QUIET_RUN_CLOSING = 'Its run ends itself at its next daily read.';

export const HOLD_MEASURING = 'Steward is measuring its checks on production, before any fix.';

export const HOLD_WATCHING = 'Steward measures it on production once a day until the fix is live.';

export const HOLD_RECORDING_LOOK = "Argus saw it fixed; Steward is writing it resolved.";

export const QUIET_RESOLVED_BY_WATCH = 'Resolved by its own watch; the run is ending.';

export const QUIET_RESOLVED_BY_LOOK = "Resolved by Argus's look; the run is ending.";

export const QUIET_RESOLVED_AT_VERDICT = 'Resolved at the verdict; the run is ending.';

export function holdLineFor(input: { status: string; run: FindingRunView; refusal: string | null; autoFix: boolean }): string | null {
  const { run } = input;
  if (input.status !== 'approved') return null;
  if (run.open && run.step === 'measuring') return HOLD_MEASURING;
  if (run.open && run.step === 'watching') return HOLD_WATCHING;
  if (run.open && run.step === 'recording-look') return HOLD_RECORDING_LOOK;
  if (run.open && run.step !== 'waiting-fix') return null;
  if (input.refusal) return `The fixer's gate refuses it: ${input.refusal}.`;
  if (!run.open) return input.autoFix ? 'Waits for you: Fix starts it.' : 'Waits for you: the site has no auto_fix, so Fix starts it.';
  if (run.lastFixError) return `The last fix attempt failed: ${run.lastFixError}`;
  if (run.issueUrl) return 'Its fix issue ended without a merged PR; Fix retries it.';
  return input.autoFix ? 'Waits for the fixer; its run reads its settings again within a day.' : 'Waits for you: the site has no auto_fix, so Fix starts it.';
}

export function driftFor(
  status: string,
  fileStatus: string | null,
  run: FindingRunView,
  context: DriftContext = {},
): string[] {
  return assessRow(status, fileStatus, run, context).drift;
}

export function assessRow(
  status: string,
  fileStatus: string | null,
  run: FindingRunView,
  context: DriftContext = {},
): { drift: string[]; quietReason: string | null } {
  const drift: string[] = [];
  let quietReason: string | null = null;
  if (fileStatus !== null && fileStatus !== status) {
    drift.push(`INDEX.md says ${status}, the file says ${fileStatus}`);
  }
  switch (rowGroup(status)) {
    case 'verdict':
      if (!run.open) drift.push(`${status} with no open run`);
      break;
    case 'flight':
      if (!run.open) {
        if (status === 'approved' && context.stopAfter === 'verdict') quietReason = QUIET_NO_FIXER;
        else drift.push(`${status} with no open run`);
      } else if (run.step === 'waiting-verdict') drift.push(`${status}, but the run still waits for a verdict`);
      else if (status === 'fixing' && run.step === 'waiting-fix') drift.push('fixing, but the run waits for a fix');
      else if (run.step === 'done') drift.push(`${status}, but the run is done`);
      break;
    case 'done':
      if (run.open) {
        if (run.step === 'waiting-fix') quietReason = QUIET_RUN_CLOSING;
        else if (run.step === 'waiting-verdict') drift.push(`${status}, but the run still waits for a verdict`);
        else if (status === 'resolved' && run.step === 'measuring') quietReason = QUIET_RESOLVED_AT_VERDICT;
        else if (status === 'resolved' && run.step === 'watching') quietReason = QUIET_RESOLVED_BY_WATCH;
        else if (status === 'resolved' && run.step === 'recording-look') quietReason = QUIET_RESOLVED_BY_LOOK;
        else drift.push(`${status} with an open run`);
      }
      break;
    case 'other':
      drift.push(`unknown status "${status}"`);
      break;
  }
  return { drift, quietReason };
}

export { siteStopAfter };

export function findingTitle(body: string): string {
  const h1 = /^#\s+(.+?)\s*$/m.exec(body);
  return h1 ? h1[1] : '';
}

function str(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

export interface ConsoleWorkflowInfo {
  workflowId: string;
  startTime: Date;
  closeTime?: Date;
  status: { name: string };
}

export interface ConsoleClient {
  workflow: {
    list(options: { query: string }): AsyncIterable<ConsoleWorkflowInfo>;
    getHandle(workflowId: string): { query<R>(def: QueryDefinition<R, []>): Promise<R> };
  };
}

export interface FindingsSources {
  repo: string;
  ghJson: (pathname: string) => Promise<any>;
  client: ConsoleClient;
  now?: () => Date;
}

const BRANCH = 'main';
const PARALLEL = 8;
const FAILED_VERIFY_DAYS = 7;

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

function errorLine(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createFindingsLoader(sources: FindingsSources): { load(): Promise<FindingsModel> } {
  const blobs = new Map<string, string>();
  const mergedPrs = new Set<string>();
  const prMerged = async (prUrl: string): Promise<boolean> => {
    if (mergedPrs.has(prUrl)) return true;
    const pr = parsePrUrl(prUrl) as { repo: string; number: number };
    try {
      const data = await sources.ghJson(`/repos/${pr.repo}/pulls/${pr.number}`);
      if (data.merged === true) mergedPrs.add(prUrl);
      return data.merged === true;
    } catch {
      return false;
    }
  };

  return {
    async load() {
      const now = sources.now?.() ?? new Date();
      const cost = { treeCalls: 0, blobReads: 0, stateQueries: 0, dispatcherQueries: 0 };

      const readBlob = async (sha: string): Promise<string> => {
        const cached = blobs.get(sha);
        if (cached !== undefined) return cached;
        cost.blobReads++;
        const blob = await sources.ghJson(`/repos/${sources.repo}/git/blobs/${sha}`);
        const text = Buffer.from(String(blob.content ?? ''), 'base64').toString('utf8');
        blobs.set(sha, text);
        return text;
      };

      cost.treeCalls++;
      const tree = await sources.ghJson(`/repos/${sources.repo}/git/trees/${BRANCH}?recursive=1`);
      const shaByPath = new Map<string, string>();
      for (const entry of (tree.tree ?? []) as { path: string; type: string; sha: string }[]) {
        if (entry.type === 'blob') shaByPath.set(entry.path, entry.sha);
      }
      const sites = [...shaByPath.keys()]
        .map((p) => /^sites\/([^/]+)\/findings\/INDEX\.md$/.exec(p)?.[1])
        .filter((s): s is string => !!s && isFindingSlug(s))
        .sort();

      const openRuns = new Map<string, ConsoleWorkflowInfo>();
      for await (const info of sources.client.workflow.list({
        query: "WorkflowType='findingWorkflow' AND ExecutionStatus='Running'",
      })) {
        openRuns.set(info.workflowId, info);
      }

      const sections: SiteSection[] = [];
      for (const site of sites) {
        const indexText = await readBlob(shaByPath.get(findingsIndexPath(site)) as string);
        const lines = parseFindingsIndex(indexText);
        const configSha = shaByPath.get(siteConfigPath(site));
        const configText = configSha ? await readBlob(configSha) : null;
        const stopAfter = configText !== null ? siteStopAfter(configText) : null;
        const autoFix = configText !== null && siteAutoFix(configText);
        const gates = new Map<string, { data: Record<string, unknown>; text: string; refusal: string | null }>();

        const rows = await mapLimit(lines, PARALLEL, async (line, index): Promise<FindingRow> => {
          const sha = shaByPath.get(findingPath(site, line.key));
          let data: Record<string, unknown> = {};
          let body = '';
          let text = '';
          if (sha) {
            text = await readBlob(sha);
            const parsed = parseFrontmatter(text);
            data = parsed.data;
            body = parsed.content;
          }
          const info = openRuns.get(findingWorkflowId(site, line.key));
          const run: FindingRunView = {
            open: !!info,
            since: info ? info.startTime.toISOString() : null,
            step: info && rowGroup(line.status) === 'verdict' ? 'waiting-verdict' : null,
            queried: false,
            queryError: null,
            prUrl: null,
            issueUrl: null,
            previewResult: null,
            lastFixError: null,
            slotLine: null,
          };
          const filePr = fixPrUrl(data);
          if (sha) {
            const refusal = line.status === 'approved' ? fixRefusal(data, parseFindingBody(text)) : null;
            gates.set(line.key, { data, text, refusal });
          }
          const rendered = renderFindingBody(body);
          const verification = sha ? parseVerificationSection(body) : null;
          return {
            site,
            key: line.key,
            status: line.status,
            fileStatus: sha ? str(data.status) : null,
            kind: line.kind || str(data.kind) || '',
            type: str(data.type),
            title: findingTitle(body) || line.key,
            titleShort: str(data.title_short),
            summary: str(data.summary),
            keyShort: str(data.key_short),
            reason: line.reason,
            priority: str(data.priority),
            verdictAt: str(data.verdict_at),
            verdictSource: str(data.verdict_source),
            opened: str(data.first_seen)?.slice(0, 10) ?? null,
            index,
            prUrl: filePr || null,
            fileMissing: !sha,
            run,
            verification,
            drift: [],
            quietReason: null,
            holdLine: null,
            body: rendered.body,
            sections: rendered.sections,
            events: sha ? buildEvents({ data, body, status: line.status, prUrl: filePr || null, verification }) : [],
            actions: {
              fix: false,
              verify: sha ? await verifyOffered({ site, data }, prMerged) : false,
            },
          };
        });

        const watched = rows.filter(
          (row) => row.run.open && (STATE_QUERIED_STATUSES as readonly string[]).includes(row.status),
        );
        const states = new Map<string, FindingState>();
        await mapLimit(watched, PARALLEL, async (row) => {
          cost.stateQueries++;
          try {
            const state = await sources.client.workflow
              .getHandle(findingWorkflowId(site, row.key))
              .query(findingStateQuery);
            states.set(row.key, state);
            row.run.queried = true;
            row.run.step = state.step ?? (state.status === 'done' ? 'done' : 'waiting-verdict');
            row.run.prUrl = state.prUrl ?? null;
            row.run.issueUrl = state.issueUrl ?? null;
            row.run.previewResult = state.previewResult ?? null;
            row.run.lastFixError = state.lastFixError ?? null;
            row.run.parked = state.parked ?? null;
            row.run.waitNote = state.waitNote ?? null;
            if (!row.prUrl && state.prUrl) row.prUrl = state.prUrl;
          } catch (err) {
            row.run.queryError = errorLine(err);
          }
        });

        const slotted = rows.filter((row) => row.run.step === 'waiting-slot');
        if (slotted.length > 0) {
          cost.dispatcherQueries++;
          let dispatch: DispatchState | null = null;
          try {
            dispatch = await sources.client.workflow.getHandle(dispatchWorkflowId(site)).query(dispatchStateQuery);
          } catch {
            dispatch = null;
          }
          for (const row of slotted) {
            row.run.slotLine = waitingSlotLine(
              dispatch,
              findingWorkflowId(site, row.key),
              states.get(row.key)?.slotPaths,
            );
          }
        }

        for (const row of rows) {
          const assessed = assessRow(row.status, row.fileStatus, row.run, { stopAfter });
          row.drift = assessed.drift;
          row.quietReason = assessed.quietReason;
          const gate = gates.get(row.key);
          if (gate) {
            row.actions.fix = fixOffered({
              site,
              status: row.status,
              runOpen: row.run.open,
              runStep: row.run.step,
              parkTakesFix: row.run.parked ? parkTakesFix(row.run.parked.stage) : false,
              issueUrl: row.run.issueUrl,
              stopAfter,
              data: gate.data,
              text: gate.text,
            });
            row.holdLine = row.quietReason ? null : holdLineFor({ status: row.status, run: row.run, refusal: gate.refusal, autoFix });
          }
          if (assessed.quietReason === QUIET_RUN_CLOSING) row.holdLine = QUIET_RUN_CLOSING;
          const parked = parkHoldLine(row.run);
          if (parked) row.holdLine = parked;
          if (row.run.open && row.run.step === 'parked' && row.run.parked?.stage === 'verify') row.actions.verify = true;
          if (row.fileMissing) row.drift.unshift('no finding file');
        }

        const counts: Record<string, number> = {};
        for (const line of lines) counts[line.status] = (counts[line.status] ?? 0) + 1;
        const keys = new Set(lines.map((l) => l.key));
        const prefix = `finding/${site}/`;
        const siteRuns = [...openRuns.keys()].filter((id) => id.startsWith(prefix));
        sections.push({
          site,
          rows,
          counts,
          openRuns: siteRuns.length,
          orphanRuns: siteRuns.filter((id) => !keys.has(id.slice(prefix.length))).sort(),
        });
      }

      const since = new Date(now.getTime() - FAILED_VERIFY_DAYS * 24 * 60 * 60 * 1000).toISOString();
      const failedVerifies: FailedVerifyRun[] = [];
      for await (const info of sources.client.workflow.list({
        query:
          "WorkflowType='verifyFindingWorkflow' AND ExecutionStatus!='Running' AND ExecutionStatus!='Completed' " +
          `AND CloseTime > '${since}'`,
      })) {
        const [, site = '', key = ''] = info.workflowId.split('/');
        failedVerifies.push({
          workflowId: info.workflowId,
          site,
          key,
          status: info.status.name,
          closeTime: info.closeTime ? info.closeTime.toISOString() : null,
        });
      }
      failedVerifies.sort((a, b) => (b.closeTime ?? '').localeCompare(a.closeTime ?? ''));

      return { generatedAt: now.toISOString(), repo: sources.repo, sites: sections, failedVerifies, cost };
    },
  };
}

