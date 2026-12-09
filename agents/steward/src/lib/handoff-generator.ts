import { runClaude } from './claude-runner.js';
import {
  HANDOFF_GENERATOR_TOOLS,
  HANDOFF_SYSTEM_PROMPT,
  cleanHandoff,
  fixerChildEnv,
  handoffGeneratorPrompt,
  validateHandoff,
} from './fixer.js';
import {
  parseVerifyReply,
  urlLabel,
  validateGeneratedBlock,
  verifyBlockGuide,
  verifyCoverageGuide,
  type VerifyCheck,
  type VerifyCoverageEntry,
  type VerifyCheckResult,
} from './verify-checks.js';

export const GENERATOR_TIMEOUT_MS = 10 * 60_000;

export const GENERATOR_STALL_MS = 4 * 60_000;

export interface HandoffDraftOptions {
  key: string;
  findingText: string;
  cwd: string;
  origin: string;
  signal: AbortSignal;
  onActivity?: (activity: string) => void;
}

export interface HandoffDraft {
  handoff: string | null;
  problems: string[];
  cancelled: boolean;
  exitCode: number;
  timedOut: boolean;
  stalled: boolean;
  stderrTail: string;
  claude: { model: string | null; costUsd: number | null; durationMs: number | null; numTurns: number | null };
}

export function handoffGeneratorArgs(prompt: string, systemPrompt: string = HANDOFF_SYSTEM_PROMPT): string[] {
  return [
    '-p',
    prompt,
    '--output-format',
    'stream-json',
    '--verbose',
    '--system-prompt',
    systemPrompt,
    '--strict-mcp-config',
    '--safe-mode',
    '--tools',
    HANDOFF_GENERATOR_TOOLS.join(','),
  ];
}

export async function draftHandoff(options: HandoffDraftOptions): Promise<HandoffDraft> {
  const run = await runClaude({
    command: 'claude',
    argv: handoffGeneratorArgs(handoffGeneratorPrompt({ key: options.key, finding: options.findingText, origin: options.origin })),
    cwd: options.cwd,
    env: fixerChildEnv(process.env),
    signal: options.signal,
    timeoutMs: GENERATOR_TIMEOUT_MS,
    stallMs: GENERATOR_STALL_MS,
    onActivity: options.onActivity,
  });
  const handoff = run.exitCode === 0 && run.state.finalMessage ? cleanHandoff(run.state.finalMessage) : null;
  return {
    handoff,
    problems: handoff ? validateHandoff(handoff, options.key, options.origin) : [],
    cancelled: run.cancelled,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    stalled: run.stalled,
    stderrTail: run.stderrTail,
    claude: {
      model: run.state.model,
      costUsd: run.state.costUsd,
      durationMs: run.state.durationMs,
      numTurns: run.state.numTurns,
    },
  };
}

export const VERIFY_BLOCK_SYSTEM_PROMPT =
  'You turn a finding about a website into checks a program runs against the live site. You read the code first, with the read-only tools you have. Your final message is one YAML document and nothing else: no preamble, no code fence around it, no closing remark.';

const VERIFY_REPLY_TEMPLATE = [
  'verify:',
  '  - url: <a URL on the production origin>',
  '    kind: <kind>',
  '    expect: <what the kind expects>',
  'coverage:',
  '  - surface: <a URL, endpoint, file or page the finding names>',
  '    checks: [<the number of each check that measures it>]',
  '  - surface: <a surface no check can measure>',
  '    reason: <why no check can measure it>',
];

export function verifyBlockPrompt(args: { key: string; finding: string; handoff: string; origin: string }): string {
  return [
    'Write the checks that show one fixed finding is fixed on the live site.',
    `The fix is merged and deployed at ${args.origin}. Your working directory is a checkout of the site repository with the fix in it. Read the code the handoff changed, so each check expects what the site now serves.`,
    '',
    ...verifyBlockGuide(args.origin),
    '',
    'Build the checks from the finding\'s "How to measure" and nothing else, as the handoff\'s Verify section reads it.',
    '',
    ...verifyCoverageGuide(),
    '',
    'Reply with exactly this YAML document:',
    '',
    ...VERIFY_REPLY_TEMPLATE,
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
  ].join('\n');
}

export interface VerifyBlockRejection {
  checks: VerifyCheck[];
  results: VerifyCheckResult[] | null;
  broken: string | null;
}

export function verifyBlockRetryPrompt(args: {
  key: string;
  finding: string;
  handoff: string;
  origin: string;
  rejected: VerifyBlockRejection;
}): string {
  const { rejected } = args;
  const measured = rejected.results
    ? rejected.results.map((row) => {
        const check = rejected.checks[row.n - 1];
        return `${row.n}. \`${row.kind}\` ${urlLabel(row.url)}, expect ${JSON.stringify(check?.expect)}: measured ${row.measured}. ${row.pass ? 'It PASSES before the fix, so it does not show the defect.' : 'It fails before the fix, as it should.'}`;
      })
    : rejected.checks.map((check, i) => `${i + 1}. \`${check.kind}\` ${urlLabel(check.url)}, expect ${JSON.stringify(check.expect)}`);
  return [
    'Write the checks that will show one finding is fixed on the live site.',
    `The fix is not written yet. Production at ${args.origin} still has the defect, and your working directory is a checkout of the site repository at the commit the fix will branch from. Every check must fail on production now and pass once the fix is live.`,
    '',
    'A first block was written for this handoff and run against production before the fix. It did not hold:',
    '',
    ...measured,
    ...(rejected.broken ? ['', `The test could not finish: ${rejected.broken}`] : []),
    '',
    'Write the whole block again. Keep a check that fails before the fix only if it measures the defect the finding describes. Replace every check that passes: read the page source and the code, and expect the value the fixed page will serve, which the page does not serve now.',
    '',
    ...verifyBlockGuide(args.origin),
    '',
    'Build the checks from the finding\'s "How to measure" and nothing else, as the handoff\'s Verify section reads it.',
    '',
    ...verifyCoverageGuide(),
    '',
    'Reply with exactly this YAML document:',
    '',
    ...VERIFY_REPLY_TEMPLATE,
    '',
    `The finding, \`${args.key}\`:`,
    '',
    '<finding>',
    args.finding.trim(),
    '</finding>',
    '',
    'The handoff the fix will be built from:',
    '',
    '<handoff>',
    args.handoff.trim(),
    '</handoff>',
  ].join('\n');
}

export interface VerifyBlockDraft {
  checks: VerifyCheck[] | null;
  coverage: VerifyCoverageEntry[] | null;
  problems: string[];
  cancelled: boolean;
  exitCode: number;
  timedOut: boolean;
  stalled: boolean;
  stderrTail: string;
  claude: HandoffDraft['claude'];
}

export async function draftVerifyBlock(
  options: HandoffDraftOptions & { handoff: string; rejected?: VerifyBlockRejection },
): Promise<VerifyBlockDraft> {
  const prompt = { key: options.key, finding: options.findingText, handoff: options.handoff, origin: options.origin };
  const run = await runClaude({
    command: 'claude',
    argv: handoffGeneratorArgs(
      options.rejected ? verifyBlockRetryPrompt({ ...prompt, rejected: options.rejected }) : verifyBlockPrompt(prompt),
      VERIFY_BLOCK_SYSTEM_PROMPT,
    ),
    cwd: options.cwd,
    env: fixerChildEnv(process.env),
    signal: options.signal,
    timeoutMs: GENERATOR_TIMEOUT_MS,
    stallMs: GENERATOR_STALL_MS,
    onActivity: options.onActivity,
  });
  const reply = run.exitCode === 0 && run.state.finalMessage ? parseVerifyReply(run.state.finalMessage) : null;
  const validated = reply?.present ? validateGeneratedBlock(reply.raw, reply.coverageRaw, options.origin) : null;
  const valid = validated !== null && validated.problems.length === 0;
  return {
    checks: valid ? validated.checks : null,
    coverage: valid ? validated.coverage : null,
    problems: reply && !reply.present ? ['the reply is not a YAML document with a "verify" key'] : (validated?.problems ?? []),
    cancelled: run.cancelled,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    stalled: run.stalled,
    stderrTail: run.stderrTail,
    claude: {
      model: run.state.model,
      costUsd: run.state.costUsd,
      durationMs: run.state.durationMs,
      numTurns: run.state.numTurns,
    },
  };
}
