import { parseFrontmatter } from './frontmatter.js';
import type { VerifyCoverageEntry } from './verify-checks.js';

export const DIFF_REVIEW_MAX_CHARS = 60_000;

export type DiffProblemKind = 'unexplained' | 'error';

export const DIFF_PROBLEM_KINDS: DiffProblemKind[] = ['unexplained', 'error'];

export interface DiffProblem {
  file: string;
  line: number | null;
  kind: DiffProblemKind;
  note: string;
}

export interface FixerDiffReview {
  problems: DiffProblem[];
  incomplete: string | null;
}

export const DIFF_REVIEW_SYSTEM_PROMPT =
  'You review one code change against the request that asked for it. You have no tools: everything you need is in the message. You never rewrite the change; you only report. Your final message is one YAML document and nothing else: no preamble, no code fence around it, no closing remark.';

export function diffReviewArgs(): string[] {
  return [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--system-prompt',
    DIFF_REVIEW_SYSTEM_PROMPT,
    '--strict-mcp-config',
    '--safe-mode',
    '--tools',
    '',
  ];
}

export function diffReviewPrompt(args: {
  key: string;
  finding: string;
  handoff: string;
  diff: string;
  coverage?: VerifyCoverageEntry[] | null;
}): string {
  const coverage = args.coverage ?? null;
  return [
    'Review the diff below. It is one automated fix for one finding about a website. The finding says what was wrong, and the handoff says what to change.',
    '',
    'Report two kinds of problem, and nothing else:',
    '',
    '1. `unexplained`: a hunk the finding and the handoff do not call for. A change a task in the handoff names is explained, and so is a test the handoff asks for. Judge each hunk on its own.',
    ...(coverage
      ? [
          '   A changed file that serves a surface the coverage map below does not name is also `unexplained`, whatever the handoff says: no check was written for that surface. A test file is not a surface.',
        ]
      : []),
    '2. `error`: a new mistake in a changed line. A typo, a missing or doubled space, a punctuation slip, broken markup, or broken syntax. Read every added line character by character, prose inside strings included. A mistake on a line the diff did not change is not reported.',
    '',
    'Do not report style preferences, better wordings, or anything the fix might also have done.',
    '',
    'Reply with exactly this YAML document:',
    '',
    'problems:',
    '  - file: <the path as the diff names it>',
    '    line: <the line number in the new file>',
    '    kind: unexplained | error',
    '    note: <one sentence: what is wrong, quoting the text>',
    '',
    'When there is no problem, reply with exactly:',
    '',
    'problems: []',
    '',
    `The finding, \`${args.key}\`:`,
    '',
    '<finding>',
    args.finding.trim(),
    '</finding>',
    '',
    'The handoff the fix was built from:',
    '',
    '<handoff>',
    args.handoff.trim(),
    '</handoff>',
    '',
    ...(coverage
      ? [
          'The coverage map: every surface the finding names, and the checks on the live site that measure it.',
          '',
          '<coverage>',
          ...coverage.map((entry) =>
            'checks' in entry
              ? `- ${entry.surface}: checks ${entry.checks.join(', ')}`
              : `- ${entry.surface}: no check, because ${entry.reason}`,
          ),
          '</coverage>',
          '',
        ]
      : []),
    'The diff:',
    '',
    '<diff>',
    args.diff.trimEnd(),
    '</diff>',
  ].join('\n');
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function parseDiffReviewReply(raw: string): { problems: DiffProblem[] } | { error: string } {
  let text = raw.replace(/\r\n/g, '\n').trim();
  const fenced = /^```(?:ya?ml)?\n([\s\S]*)\n```$/.exec(text);
  if (fenced) text = fenced[1].trim();
  text = text.replace(/^---\n/, '').replace(/\n---$/, '');
  let data: unknown;
  try {
    data = parseFrontmatter(`---\n${text}\n---\n`).data;
  } catch (err) {
    return { error: `the reply is not YAML (${err instanceof Error ? err.message.split('\n')[0] : String(err)})` };
  }
  if (!isRecord(data) || !Object.prototype.hasOwnProperty.call(data, 'problems')) {
    return { error: 'the reply is not a YAML document with a "problems" key' };
  }
  const list = data.problems ?? [];
  if (!Array.isArray(list)) return { error: '"problems" is not a list' };

  const problems: DiffProblem[] = [];
  for (const [i, entry] of list.entries()) {
    const n = i + 1;
    if (!isRecord(entry)) return { error: `problem ${n} is not a mapping` };
    const { file, line, kind, note } = entry;
    if (typeof file !== 'string' || !file.trim()) return { error: `problem ${n} has no file` };
    if (line != null && !(Number.isInteger(line) && (line as number) > 0)) {
      return { error: `problem ${n} has a line that is not a positive whole number` };
    }
    if (!DIFF_PROBLEM_KINDS.includes(kind as DiffProblemKind)) {
      return { error: `problem ${n} has kind ${JSON.stringify(kind)}, not ${DIFF_PROBLEM_KINDS.join(' or ')}` };
    }
    if (typeof note !== 'string' || !note.trim()) return { error: `problem ${n} has no note` };
    problems.push({
      file: file.trim(),
      line: (line as number | null | undefined) ?? null,
      kind: kind as DiffProblemKind,
      note: note.replace(/\s+/g, ' ').trim(),
    });
  }
  return { problems };
}

export function diffReviewProblem(review: FixerDiffReview): string | null {
  if (review.incomplete) return `**The diff review did not finish.** ${review.incomplete}`;
  const n = review.problems.length;
  if (n === 0) return null;
  return `**The diff review reported ${n === 1 ? 'a problem' : `${n} problems`}.** The fix may have changed more than the finding asks. They are under Review.`;
}

export function diffReviewLines(review: FixerDiffReview): string[] {
  const lines = [
    '## Review',
    '',
    'A separate model call read this diff against the finding and the handoff, with nothing from the fixer\'s run. It reports hunks the finding does not call for (`unexplained`) and new mistakes in changed lines (`error`). It never edits the diff.',
    '',
  ];
  if (review.incomplete) {
    lines.push(`The review did not finish: ${review.incomplete}`, '');
  } else if (review.problems.length === 0) {
    lines.push('No problems reported.', '');
  } else {
    for (const problem of review.problems) {
      const where = problem.line ? `${problem.file}:${problem.line}` : problem.file;
      lines.push(`- \`${problem.kind}\` \`${where}\`: ${problem.note}`);
    }
    lines.push('');
  }
  return lines;
}
