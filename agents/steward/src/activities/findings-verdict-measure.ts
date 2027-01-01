import { ApplicationFailure } from '@temporalio/activity';
import { parseFrontmatter } from '../lib/frontmatter.js';
import { branchSha, commitFiles, fastForwardBranch, readRepoFile } from '../lib/github-contents.js';
import { log } from '../lib/logger.js';
import {
  FINDINGS_BRANCH,
  buildVerdictMeasureSection,
  setFindingVerdictMeasure,
  setFindingVerification,
  setIndexStatus,
  type VerdictMeasure,
  type Verification,
} from '../lib/findings.js';

export interface WriteFindingVerdictMeasureInput {
  repo: string;
  key: string;
  findingPath: string;
  indexPath: string;
  measure: VerdictMeasure;
  verification?: Verification;
}

export interface WriteFindingVerdictMeasureResult {
  commitSha: string | null;
}

export async function writeFindingVerdictMeasure(input: WriteFindingVerdictMeasureInput): Promise<WriteFindingVerdictMeasureResult> {
  const { findingPath, indexPath, measure, verification } = input;
  const head = await branchSha(FINDINGS_BRANCH, input.repo);
  const finding = await readRepoFile(findingPath, FINDINGS_BRANCH, input.repo);
  if (!finding) throw ApplicationFailure.nonRetryable(`${findingPath} is not in ${input.repo} at ${FINDINGS_BRANCH}.`, 'FindingMissing');
  const before = (parseFrontmatter(finding.text).data ?? {}) as Record<string, unknown>;

  const written = finding.text.replace(/\r\n/g, '\n').includes(buildVerdictMeasureSection(measure));
  const retry = written && (verification ? before.status === 'resolved' : before.status === 'approved');
  if (retry) return { commitSha: null };
  if (before.status !== 'approved' || before.resolved_run) {
    throw ApplicationFailure.nonRetryable(
      `${findingPath} is ${String(before.status ?? 'without a status')}${before.resolved_run ? ` with resolved_run ${String(before.resolved_run)}` : ''}, not approved and unresolved, so the measurement at the verdict is not written.`,
      'FindingMoved',
    );
  }

  let text: string;
  try {
    text = setFindingVerdictMeasure(finding.text, measure);
    if (verification) text = setFindingVerification(text, verification);
  } catch (err) {
    throw ApplicationFailure.nonRetryable(`${findingPath}: ${err instanceof Error ? err.message : String(err)}`, 'FindingMalformed');
  }
  const readBack = (parseFrontmatter(text).data ?? {}) as Record<string, unknown>;
  const wanted = verification ? 'resolved' : 'approved';
  if (readBack.status !== wanted || (verification && !readBack.resolved_run)) {
    throw ApplicationFailure.nonRetryable(`${findingPath}: the edited frontmatter did not read back as ${wanted}.`, 'FindingMalformed');
  }

  const files: { path: string; text: string }[] = [];
  if (text !== finding.text) files.push({ path: findingPath, text });
  if (verification) {
    const index = await readRepoFile(indexPath, FINDINGS_BRANCH, input.repo);
    if (!index) throw ApplicationFailure.nonRetryable(`${indexPath} is not in ${input.repo} at ${FINDINGS_BRANCH}.`, 'FindingMissing');
    let indexText: string;
    try {
      indexText = setIndexStatus(index.text, input.key, 'resolved');
    } catch (err) {
      throw ApplicationFailure.nonRetryable(`${indexPath}: ${err instanceof Error ? err.message : String(err)}`, 'FindingMissing');
    }
    if (indexText !== index.text) files.push({ path: indexPath, text: indexText });
  }

  if (files.length === 0) return { commitSha: null };
  const message = verification ? `verdict ${input.key}: measured, resolved` : `verdict ${input.key}: measured`;
  const commit = await commitFiles({ repo: input.repo, parent: head, message, files });
  if (!(await fastForwardBranch(FINDINGS_BRANCH, commit, input.repo))) {
    throw ApplicationFailure.retryable(`${FINDINGS_BRANCH} moved while ${input.key} was written; retrying on the new head.`, 'BranchMoved');
  }
  log.info({ activity: 'writeFindingVerdictMeasure', key: input.key, commit, files: files.map((f) => f.path) }, 'verdict measurement written');
  return { commitSha: commit };
}
