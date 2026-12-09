import type { Client } from '@temporalio/client';
import {
  ARGUS_REPO,
  FINDINGS_DEFAULT_SITE,
  NAMESPACE,
  PROD_ORIGIN,
  QUEUE_FINDINGS,
  WEB_UI,
} from '../config.js';
import { readFinding, writeFindingReturned } from '../activities/findings.js';
import { FixRefused, requestFix, type FixRequested } from './finding-fix.js';
import { ResumeRefused, parkedElsewhereLine, parkedRun, requestResume, resumedLine } from './finding-resume.js';
import { LIFECYCLE_CANCEL_WAIT_MS, VerifyRefused, buildVerifyInput, cancelLifecycleRun, verifyFindingPaths, type LifecycleRunClosed } from './finding-verify.js';
import { gh } from './github.js';
import {
  findingWorkflowId,
  fixPrUrl,
  fixRefusal,
  parseFindingBody,
  parsePrUrl,
  verifyRefusal,
  verifyWorkflowId,
} from './findings.js';
import { verifyFindingWorkflow, type VerifyFindingResult } from '../workflows/verify-finding.js';

const runLink = (workflowId: string) => `${WEB_UI}/namespaces/${NAMESPACE}/workflows/${encodeURIComponent(workflowId)}`;

export async function readPrState(prUrl: string): Promise<'open' | 'merged' | 'closed'> {
  const pr = parsePrUrl(prUrl) as { repo: string; number: number };
  const data = await gh(`/repos/${pr.repo}/pulls/${pr.number}`);
  return data.merged === true ? 'merged' : data.state === 'closed' ? 'closed' : 'open';
}

export function requestFindingFix(
  client: Client,
  site: string,
  key: string,
  say: (line: string) => void,
  source: 'cli' | 'console' = 'cli',
): Promise<FixRequested> {
  return requestFix(
    {
      client,
      source,
      repo: ARGUS_REPO,
      taskQueue: QUEUE_FINDINGS,
      origin: site === FINDINGS_DEFAULT_SITE ? PROD_ORIGIN : undefined,
      readFinding: (p) => readFinding(ARGUS_REPO, p),
      readPr: readPrState,
      returnFinding: writeFindingReturned,
      say,
    },
    site,
    key,
  );
}

export const FIX_NEXT_STEP =
  'It starts a fix child on the hosted worker, which opens one PR or parks with one notice, then waits for the merge, the deploy and the verify.';

export interface FixStarted {
  workflowId: string;
  webUrl: string;
  nextStep: string;
}

export function fixStarted(requested: FixRequested): FixStarted {
  const workflowId = requested.lifecycle.workflowId;
  return { workflowId, webUrl: runLink(workflowId), nextStep: FIX_NEXT_STEP };
}

export function fixOffered(input: {
  site: string;
  status: string;
  runOpen: boolean;
  runStep?: string | null;
  parkTakesFix?: boolean;
  issueUrl?: string | null;
  stopAfter: string | null;
  data: Record<string, unknown>;
  text: string;
}): boolean {
  if (input.runOpen && input.runStep === 'parked') return input.parkTakesFix === true;
  if (input.status !== 'approved') return false;
  if (input.runOpen && !(input.runStep === 'waiting-fix' && !input.issueUrl)) return false;
  if (input.site !== FINDINGS_DEFAULT_SITE || input.stopAfter === 'verdict') return false;
  return fixRefusal(input.data, parseFindingBody(input.text)) === null;
}

export async function verifyOffered(
  input: { site: string; data: Record<string, unknown> },
  prMerged: (prUrl: string) => Promise<boolean>,
): Promise<boolean> {
  if (input.site !== FINDINGS_DEFAULT_SITE || input.data.status !== 'fixing') return false;
  if (verifyRefusal(input.data) !== null) return false;
  const prUrl = fixPrUrl(input.data);
  return parsePrUrl(prUrl) !== null && (await prMerged(prUrl));
}

export interface VerifyStarted {
  workflowId: string;
  input: ReturnType<typeof buildVerifyInput>;
  handle: Awaited<ReturnType<Client['workflow']['start']>>;
}

export async function verifyPrecondition(site: string, key: string, root?: string): Promise<void> {
  if (site !== FINDINGS_DEFAULT_SITE) {
    throw new VerifyRefused(`verify knows the production origin of ${FINDINGS_DEFAULT_SITE} only, not ${site}.`);
  }
  const { data } = await readFinding(ARGUS_REPO, verifyFindingPaths(site, key, root).findingPath);
  const refusal = verifyRefusal(data);
  if (refusal) throw new VerifyRefused(`${key} is not verified: ${refusal}.`);
  const prUrl = fixPrUrl(data);
  if (!parsePrUrl(prUrl)) throw new VerifyRefused(`${key} has no links.pr to a pull request, so its fix is not known to be live.`);
  const state = await readPrState(prUrl);
  if (state !== 'merged') throw new VerifyRefused(`${prUrl} is ${state}, not merged, so its fix is not on production.`);
}

export async function startVerify(
  client: Client,
  site: string,
  key: string,
  options: { reason?: string; root?: string } = {},
): Promise<VerifyStarted> {
  await verifyPrecondition(site, key, options.root);
  const at = new Date().toISOString();
  const input = buildVerifyInput({ site, key, repo: ARGUS_REPO, origin: PROD_ORIGIN, at, reason: options.reason, root: options.root });
  const workflowId = verifyWorkflowId(site, key, at);
  const handle = await client.workflow.start(verifyFindingWorkflow, { workflowId, taskQueue: QUEUE_FINDINGS, args: [input] });
  return { workflowId, input, handle };
}

export interface VerifyFinished {
  result: VerifyFindingResult;
  lifecycle: { id: string; closed: LifecycleRunClosed } | null;
}

export async function finishVerify(client: Client, site: string, key: string, started: VerifyStarted): Promise<VerifyFinished> {
  const result = (await started.handle.result()) as VerifyFindingResult;
  if (started.input.findingPath !== verifyFindingPaths(site, key).findingPath) return { result, lifecycle: null };
  if (result.outcome !== 'resolved' && result.outcome !== 'confirmed') return { result, lifecycle: null };
  const lifecycle = client.workflow.getHandle(findingWorkflowId(site, key));
  return { result, lifecycle: { id: lifecycle.workflowId, closed: await cancelLifecycleRun(lifecycle, LIFECYCLE_CANCEL_WAIT_MS) } };
}

export interface VerifyLaunched {
  workflowId: string;
  webUrl: string;
  nextStep: string;
}

export async function launchVerify(
  client: Client,
  site: string,
  key: string,
  onDone: (outcome: { workflowId: string; finished?: VerifyFinished; error?: unknown }) => void,
): Promise<VerifyLaunched> {
  const parked = await parkedRun(client, site, key);
  if (parked) {
    if (parked.parked?.stage !== 'verify') throw new VerifyRefused(parkedElsewhereLine(key, parked));
    try {
      const accepted = await requestResume(client, site, key, new Date().toISOString(), 'console');
      return { workflowId: accepted.workflowId, webUrl: runLink(accepted.workflowId), nextStep: resumedLine(key, accepted) };
    } catch (err) {
      if (err instanceof ResumeRefused) throw new VerifyRefused(err.message);
      throw err;
    }
  }
  const started = await startVerify(client, site, key);
  finishVerify(client, site, key, started).then(
    (finished) => onDone({ workflowId: started.workflowId, finished }),
    (error: unknown) => onDone({ workflowId: started.workflowId, error }),
  );
  return {
    workflowId: started.workflowId,
    webUrl: runLink(started.workflowId),
    nextStep: 'Production is being measured. The finding is written resolved or reopened when the run ends: refresh to see it.',
  };
}

export { FixRefused, VerifyRefused };
