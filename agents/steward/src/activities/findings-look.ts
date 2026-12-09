import { ApplicationFailure } from '@temporalio/activity';
import { parseFrontmatter } from '../lib/frontmatter.js';
import { branchSha, commitFiles, fastForwardBranch, readRepoFile } from '../lib/github-contents.js';
import { log } from '../lib/logger.js';
import { setIndexStatus } from '../lib/findings.js';
import { hasRecheckSection, isArgusRunId, resolvedByLook, setFindingLookResolved, type LookResolvedBy } from '../lib/finding-look.js';

const BRANCH = 'main';

export interface WriteFindingLookInput {
  repo: string;
  site: string;
  key: string;
  findingPath: string;
  indexPath: string;
  run: string;
  by: string;
  via?: 'message' | 'file';
}

export interface WriteFindingLookResult {
  by: LookResolvedBy;
  resolvedRun: string | null;
  commitSha: string | null;
}

export async function writeFindingLook(input: WriteFindingLookInput): Promise<WriteFindingLookResult> {
  if (!isArgusRunId(input.run)) {
    throw ApplicationFailure.nonRetryable(`The look's run is not an Argus run identifier: ${JSON.stringify(String(input.run).slice(0, 40))}.`, 'BadInput');
  }
  const head = await branchSha(BRANCH, input.repo);
  const finding = await readRepoFile(input.findingPath, BRANCH, input.repo);
  if (!finding) throw ApplicationFailure.nonRetryable(`${input.findingPath} is not in ${input.repo} at ${BRANCH}.`, 'FindingMissing');
  const data = (parseFrontmatter(finding.text).data ?? {}) as Record<string, unknown>;
  const resolvedRun = data.resolved_run === undefined || data.resolved_run === null ? null : String(data.resolved_run);

  if (resolvedByLook(data, input.run)) return { by: 'look', resolvedRun, commitSha: null };
  if (data.status === 'resolved') {
    return { by: finding.text.includes(input.by) ? 'watch' : 'elsewhere', resolvedRun, commitSha: null };
  }
  if (data.status !== 'approved' || resolvedRun !== null) {
    const says = typeof data.status === 'string' ? `says ${data.status}` : 'has no status';
    throw ApplicationFailure.nonRetryable(
      `${input.findingPath} ${says}${resolvedRun ? ` with resolved_run ${resolvedRun}` : ''}, so the look is not written.`,
      'FindingMoved',
    );
  }
  if (!hasRecheckSection(finding.text, input.run)) {
    throw ApplicationFailure.nonRetryable(
      `${input.findingPath} has no "## Re-check ${input.run}" section on ${BRANCH}: the body must land before the look.`,
      'LookBodyMissing',
    );
  }

  const text = setFindingLookResolved(finding.text, input.run);
  const readBack = (parseFrontmatter(text).data ?? {}) as Record<string, unknown>;
  if (!resolvedByLook(readBack, input.run)) {
    throw ApplicationFailure.nonRetryable(`${input.findingPath}: the edited frontmatter did not read back as resolved by the look.`, 'FindingMalformed');
  }
  const files = [{ path: input.findingPath, text }];
  const index = await readRepoFile(input.indexPath, BRANCH, input.repo);
  if (!index) throw ApplicationFailure.nonRetryable(`${input.indexPath} is not in ${input.repo} at ${BRANCH}.`, 'FindingMissing');
  const indexText = setIndexStatus(index.text, input.key, 'resolved');
  if (indexText !== index.text) files.push({ path: input.indexPath, text: indexText });

  const from = input.via === 'file' ? `looked_fixed ${input.run}` : `Argus run ${input.run}`;
  const message = `look ${input.key}: resolved by ${from} (${input.by})`;
  const commit = await commitFiles({ repo: input.repo, parent: head, message, files });
  if (!(await fastForwardBranch(BRANCH, commit, input.repo))) {
    throw ApplicationFailure.retryable(`${BRANCH} moved while the look on ${input.key} was written; retrying on the new head.`, 'BranchMoved');
  }
  log.info({ activity: 'writeFindingLook', key: input.key, run: input.run, commit }, 'look written');
  return { by: 'look', resolvedRun: input.run, commitSha: commit };
}
