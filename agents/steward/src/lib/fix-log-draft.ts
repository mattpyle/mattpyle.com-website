import { ApplicationFailure } from '@temporalio/activity';
import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import {
  checkEntry,
  entryData,
  entryFileText,
  entryPath,
  findingFacts,
  measureSchema,
  sentences,
  slugFromTitle,
  textPairSchema,
  type FindingFacts,
  type RuleFailure,
  type Taken,
} from './fix-log-rules.js';
import { listWords, unknownWords, type SpellingConfig, type UnknownWord } from './fix-log-spelling.js';
import { stripFences, type FixLogSend } from './llm.js';
import { withoutAgentSection } from './fix-attempt.js';

export const FIX_LOG_MAX_ATTEMPTS = 3;
export const FIX_LOG_REVIEW_ROUNDS = 2;
export const DIFF_MAX_CHARS = 60_000;

export interface DraftFixLogEntryInput {
  finding: { key: string; text: string };
  pr: { number: number; title: string; body: string; diff: string; opened: string; merged: string | null };
  brief: string;
  spelling: SpellingConfig;
  taken: Taken;
  today?: string;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface DraftUsage {
  writer: TokenUsage;
  reviewer: TokenUsage;
}

export interface ReviewProblem {
  quote: string;
  rule: string;
  reason: string;
}

export interface RemovedSentence {
  field: string;
  sentence: string;
  quote: string;
  rule: string;
  reason: string;
}

export interface DraftFixLogEntryResult {
  key: string;
  path: string;
  text: string;
  title: string;
  slug: string;
  attempts: number;
  reviewRounds: number;
  removed: RemovedSentence[];
  usage: DraftUsage;
}

export const FIX_LOG_WITHHELD = 'FixLogEntryWithheld';

export interface DraftDeps {
  send: FixLogSend;
  review?: FixLogSend;
  signal?: AbortSignal;
  onAttempt?: (attempt: number) => void;
  onReview?: (round: number) => void;
  onSpelling?: (attempt: number, words: string[]) => void;
}

export const writingSchema = z
  .object({
    title: z.string().min(1),
    lead: z.string().min(1),
    visual: z.boolean(),
    screen: z.enum(['phone', 'desktop']).optional(),
    measure: measureSchema.partial({ quoted: true }).optional(),
    text: textPairSchema.optional(),
    story: z.string().min(1),
  })
  .strict();

export type ModelWriting = z.infer<typeof writingSchema>;

export const reviewSchema = z.discriminatedUnion('verdict', [
  z.object({ verdict: z.literal('accept') }).strict(),
  z
    .object({
      verdict: z.literal('problems'),
      problems: z
        .array(z.object({ quote: z.string().min(1), rule: z.string().min(1), reason: z.string().min(1) }).strict())
        .min(1),
    })
    .strict(),
]);

const OUTPUT_CONTRACT = `## What you return

Return one JSON object and nothing else: no prose and no code fences. Its fields:

- "title": the title. Aim for 40 to 65 characters.
- "lead": the lead, one sentence under 20 words. Every sentence in every field is under 20 words: count them.
- "visual": true when something visible on a page changed.
- "screen": "phone" or "desktop", only when "visual" is true.
- "measure": the one measure, as {"label", "before", "after", "quoted"?, "sides"?}. Leave it out when you use "text".
- "text": the changed text, as {"before", "after"}, each a specimen: {"kind": "lines", "label", "lines": [{"text", "mark"?: "added" | "removed"}]}, {"kind": "spoken", "label", "words": [...]}, or {"kind": "missing", "label", "text"}. Leave it out when you use "measure".
- "story": the story, as markdown paragraphs separated by a blank line.

Do not return a slug. Steward makes it from your title. Do not return dates, keys, checks or pull request numbers: Steward writes every fact.`;

const REVIEW_CONTRACT = `## Your task: review a fix log entry

Above is the brief a writer followed. You review one entry the writer drafted. You did not write it.

The user turn gives you the finding, the fix pull request (title, body, diff), the facts Steward wrote into the entry, and the writer's fields.

1. The facts Steward wrote are true: the dates, "changes", "checks", "type", "status" and the rest. They are sources, beside the finding and the pull request. Do not judge them and never quote them, because the writer cannot change them. A problem that quotes a fact is dropped.
2. Judge only the writer's fields: "title", "lead", "measure" or "text", "visual", "screen" and "story".
3. Your main question: does the finding, the pull request or the facts hold every claim the writer's fields make? A claim no source holds is a problem, however plausible.
4. Then check each field against the brief's rules.
5. Code has already checked the rules a program can test, such as a path outside backticks in the story. Do not report those.

The first run of this writer failed most often in two ways. Look hardest for both.

1. A judgement about how the fault looked, sounded or reflected on the site. Example: "The stale heading made the page look unmaintained." The brief asks for what the reader could not do instead.
2. A number or an event that no source holds. Example: "Sections the page named that exist: 2 of 5", where the 5 counts the lines the fix added, not anything on the site.

When you doubt that a source holds a claim, search the finding and the pull request for it. In the reason, quote the closest source line you found, or name what you searched for and say no source holds it. A person reads your reason and must see what was searched.

## What you return

Return one JSON object and nothing else: no prose and no code fences. Either:

- {"verdict": "accept"} when every claim is held and every rule is met; or
- {"verdict": "problems", "problems": [{"quote", "rule", "reason"}]}, one item per problem. "quote" is the writer's text exactly as it appears in a field, short enough to find. "rule" names the brief's rule, or "unsupported" for a claim no source holds. "reason" says why, as above.

Report only real problems. Do not rewrite the entry, and ask for no change the brief does not ask for.`;

export function systemPrompt(brief: string): string {
  return `${brief.trim()}\n\n${OUTPUT_CONTRACT}\n`;
}

export function reviewSystemPrompt(brief: string): string {
  return `${brief.trim()}\n\n${REVIEW_CONTRACT}\n`;
}

function cutDiff(diff: string): string {
  if (diff.length <= DIFF_MAX_CHARS) return diff;
  return `${diff.slice(0, DIFF_MAX_CHARS)}\n[The diff is cut here: ${diff.length - DIFF_MAX_CHARS} more characters.]`;
}

const DAY_MS = 86_400_000;

export function timing(input: Pick<DraftFixLogEntryInput, 'pr' | 'today'>): string {
  const fixed = input.pr.merged ?? input.pr.opened;
  const today = input.today ?? new Date().toISOString();
  const days = Math.floor((Date.parse(today) - Date.parse(fixed)) / DAY_MS);
  const what = input.pr.merged ? 'merged' : 'was opened, not yet merged,';
  return `The fix pull request ${what} at ${fixed}. Today is ${today.slice(0, 10)}, ${Number.isFinite(days) ? days : 'an unknown number of'} days later.`;
}

function sources(input: DraftFixLogEntryInput): string[] {
  return [
    '## The finding',
    '',
    input.finding.text.trim(),
    '',
    `## The fix pull request: #${input.pr.number} ${input.pr.title}`,
    '',
    withoutAgentSection(input.pr.body).trim() || '(no body)',
    '',
    '## Its diff',
    '',
    cutDiff(input.pr.diff),
  ];
}

export function userPrompt(input: DraftFixLogEntryInput, facts: FindingFacts): string {
  const shown = {
    status: facts.status,
    confirmedBy: facts.confirmedBy,
    where: facts.where,
    confirmedOnProduction: facts.verified !== null,
    checks: facts.checks,
  };
  return [
    `Write the fix log entry for ${facts.key}.`,
    '',
    '## The facts Steward writes into the entry',
    '',
    JSON.stringify(shown, null, 2),
    '',
    timing(input),
    '',
    ...sources(input),
    '',
    '## The titles of the existing entries',
    '',
    'Your title must differ from each of these, and must not open with the same thing.',
    '',
    ...input.taken.titles.map((t) => `- ${t}`),
  ].join('\n');
}

export function reviewPrompt(input: DraftFixLogEntryInput, facts: Record<string, unknown>, writing: ModelWriting): string {
  return [
    `Review the fix log entry for ${input.finding.key}.`,
    '',
    ...sources(input),
    '',
    '## The facts Steward wrote into the entry (true; do not quote them)',
    '',
    JSON.stringify(facts, null, 2),
    '',
    timing(input),
    '',
    "## The writer's fields (judge these)",
    '',
    JSON.stringify(writing, null, 2),
  ].join('\n');
}

function correction(failures: RuleFailure[]): string {
  return [
    'Your entry fails these checks:',
    '',
    ...failures.map((f) => `- ${f.rule}: ${f.reason}`),
    '',
    'Return the whole corrected JSON object, and nothing else.',
  ].join('\n');
}

function reviewCorrection(problems: ReviewProblem[]): string {
  return [
    'A reviewer read your entry against the finding and the pull request, and found these problems:',
    '',
    ...problems.map((p) => `- "${p.quote}" (${p.rule}): ${p.reason}`),
    '',
    'Mend each one. Cut a claim no source holds rather than reword it. Return the whole corrected JSON object, and nothing else.',
  ].join('\n');
}

const writers = (w: UnknownWord): boolean => w.field === 'story' || WRITER_FIELDS.has(w.field);

const writerSpelling = (words: UnknownWord[]): RuleFailure => ({
  rule: 'spelling',
  reason: `the site's spell check does not know ${listWords(words)}. Use words it knows; backticks do not exempt a word`,
});

const factSpelling = (words: UnknownWord[]): RuleFailure => ({
  rule: 'spelling',
  reason: `the site's spell check does not know ${listWords(words)}, which the writer cannot change. ${
    words.some((w) => w.field === 'changes') ? 'Retitle the pull request, or add' : 'Add'
  } the word with \`steward dict-add\` and merge the dictionary to master`,
});

function parseWriting(raw: string): { writing: ModelWriting } | { failures: RuleFailure[] } {
  let json: unknown;
  try {
    json = JSON.parse(stripFences(raw));
  } catch (err) {
    return { failures: [{ rule: 'json', reason: `the reply is not one JSON object: ${err instanceof Error ? err.message : String(err)}` }] };
  }
  const parsed = writingSchema.safeParse(json);
  if (parsed.success) return { writing: parsed.data };
  return {
    failures: parsed.error.issues.map((i) => ({ rule: 'shape', reason: `${i.path.join('.') || '(reply)'}: ${i.message}` })),
  };
}

export const UNREAD_REVIEW_RULE = 'review';

const unread = (reason: string): ReviewProblem => ({ quote: '(the whole entry)', rule: UNREAD_REVIEW_RULE, reason });

export function parseReview(raw: string): ReviewProblem[] {
  let json: unknown;
  try {
    json = JSON.parse(stripFences(raw));
  } catch (err) {
    return [unread(`the reviewer's reply is not one JSON object: ${err instanceof Error ? err.message : String(err)}`)];
  }
  const parsed = reviewSchema.safeParse(json);
  if (!parsed.success) {
    return [unread(`the reviewer's reply has the wrong shape: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(reply)'}: ${i.message}`).join('; ')}`)];
  }
  return parsed.data.verdict === 'accept' ? [] : parsed.data.problems;
}

const squash = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase();

function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) strings(v, out);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) strings(v, out);
  return out;
}

export function mendable(problems: ReviewProblem[], writing: ModelWriting, facts: Record<string, unknown>): ReviewProblem[] {
  const written = squash(strings(writing).join('\n'));
  const factText = squash(strings(facts).join('\n'));
  return problems.filter((p) => {
    if (p.rule === UNREAD_REVIEW_RULE) return false;
    const q = squash(p.quote);
    return written.includes(q) || !factText.includes(q);
  });
}

const collapse = (s: string): string => s.replace(/\s+/g, ' ').trim();

function cutRanges(text: string, ranges: ReadonlyArray<readonly [number, number]>): string {
  let out = text;
  for (const [start, end] of [...ranges].sort((a, b) => b[0] - a[0])) {
    let to = end;
    while (to < out.length && /[ \t]/.test(out[to])) to++;
    out = out.slice(0, start) + out.slice(to);
  }
  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

export type Removal = { writing: ModelWriting; removed: RemovedSentence[] } | { withheld: string };

export function removeObjected(writing: ModelWriting, notes: ReviewProblem[]): Removal {
  const next: ModelWriting = structuredClone(writing);
  const fields: Array<{ field: string; get: () => string; set: (s: string) => void }> = [
    { field: 'title', get: () => next.title, set: (s) => (next.title = s) },
    { field: 'lead', get: () => next.lead, set: (s) => (next.lead = s) },
    { field: 'story', get: () => next.story, set: (s) => (next.story = s) },
  ];
  const measure = next.measure;
  if (measure) fields.push({ field: 'measure label', get: () => measure.label, set: (s) => (measure.label = s) });

  const quotes = notes.map((n) => collapse(n.quote));
  const empty = quotes.findIndex((q) => q === '');
  if (empty >= 0) return { withheld: `a problem quotes no text: ${notes[empty].reason}` };

  const matched = new Set<number>();
  const removed: RemovedSentence[] = [];
  for (const { field, get, set } of fields) {
    const text = get();
    const ranges: Array<[number, number]> = [];
    for (const sentence of sentences(text)) {
      const held = quotes.findIndex((q) => collapse(sentence.text).includes(q));
      if (held < 0) continue;
      quotes.forEach((q, i) => collapse(sentence.text).includes(q) && matched.add(i));
      ranges.push([sentence.start, sentence.end]);
      removed.push({ field, sentence: sentence.text, quote: notes[held].quote, rule: notes[held].rule, reason: notes[held].reason });
    }
    if (ranges.length === 0) continue;
    const kept = cutRanges(text, ranges);
    if (kept === '') return { withheld: `removing the sentence of the ${field} that the reviewer objects to leaves the ${field} empty` };
    set(kept);
  }

  for (const [i, note] of notes.entries()) {
    if (!matched.has(i)) {
      const elsewhere = collapse(strings(writing).join('\n')).includes(quotes[i]);
      return {
        withheld: `no one sentence of the title, lead, story or measure label holds the quote "${note.quote}"${
          elsewhere ? ' (it is in a field that quotes the site, or runs across two sentences)' : ' (it is not in the entry)'
        }`,
      };
    }
  }
  const remaining = collapse(strings(next).join('\n'));
  const left = quotes.findIndex((q) => remaining.includes(q));
  if (left >= 0) return { withheld: `the quote "${notes[left].quote}" is still in the entry after the removal` };
  return { writing: next, removed };
}

const WRITER_FIELDS = new Set(['title', 'slug', 'lead', 'visual', 'screen', 'measures', 'text']);

function factsOf(data: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(data).filter(([k]) => !WRITER_FIELDS.has(k)));
}

interface Passed {
  writing: ModelWriting;
  text: string;
  facts: Record<string, unknown>;
}

const addUsage = (into: TokenUsage, u: TokenUsage): void => {
  into.inputTokens += u.inputTokens;
  into.outputTokens += u.outputTokens;
};

export async function draftFixLogEntry(input: DraftFixLogEntryInput, deps: DraftDeps): Promise<DraftFixLogEntryResult> {
  const facts = findingFacts(input.finding.text);
  if (!facts || facts.key !== input.finding.key) {
    throw ApplicationFailure.nonRetryable(`${input.finding.key}: the finding has no fix pull request, or another key.`, 'FindingNotInLog');
  }
  if (facts.pr !== input.pr.number) {
    throw ApplicationFailure.nonRetryable(
      `${facts.key}: the finding's fix pull request is #${facts.pr}, not #${input.pr.number}.`,
      'FindingNotInLog',
    );
  }
  const pr = { number: input.pr.number, title: input.pr.title, opened: input.pr.opened, merged: input.pr.merged };
  const system = systemPrompt(input.brief);
  const reviewSystem = reviewSystemPrompt(input.brief);
  const review = deps.review ?? deps.send;
  const messages: Anthropic.MessageParam[] = [{ role: 'user', content: userPrompt(input, facts) }];
  const usage: DraftUsage = { writer: { inputTokens: 0, outputTokens: 0 }, reviewer: { inputTokens: 0, outputTokens: 0 } };
  let attempts = 0;

  const build = (w: ModelWriting): { data: Record<string, unknown>; text: string } => {
    const data = entryData(facts, pr, {
      title: w.title.trim(),
      lead: w.lead.trim(),
      visual: w.visual,
      ...(w.screen ? { screen: w.screen } : {}),
      ...(w.measure ? { measures: [{ ...w.measure, quoted: w.measure.quoted ?? false }] } : {}),
      ...(w.text ? { text: w.text } : {}),
      story: w.story,
    });
    return { data, text: entryFileText(data, w.story) };
  };

  const writeRound = async (): Promise<{ passed: Passed } | { failures: RuleFailure[]; unmendable?: boolean }> => {
    let failures: RuleFailure[] = [];
    let inFacts: RuleFailure[] = [];
    for (let turn = 1; turn <= FIX_LOG_MAX_ATTEMPTS; turn++) {
      attempts++;
      deps.onAttempt?.(attempts);
      const reply = await deps.send(system, messages, { signal: deps.signal });
      addUsage(usage.writer, reply.usage);
      messages.push({ role: 'assistant', content: reply.text });

      const read = parseWriting(reply.text);
      if ('writing' in read) {
        const w = read.writing;
        const { data, text } = build(w);
        failures = checkEntry(text, input.taken, { newEntry: true });
        const unknown = await unknownWords(entryPath(facts.key), text, input.spelling);
        if (unknown.length > 0) deps.onSpelling?.(attempts, [...new Set(unknown.map((u) => u.word))]);
        const mine = unknown.filter(writers);
        const fixed = unknown.filter((u) => !writers(u));
        inFacts = fixed.length > 0 ? [factSpelling(fixed)] : [];
        if (mine.length > 0) failures.push(writerSpelling(mine));
        else if (fixed.length > 0) return { failures: [...failures, ...inFacts], unmendable: true };
        if (failures.length === 0) return { passed: { writing: w, text, facts: factsOf(data) } };
      } else {
        failures = read.failures;
        inFacts = [];
      }
      if (turn < FIX_LOG_MAX_ATTEMPTS) messages.push({ role: 'user', content: correction(failures) });
    }
    return { failures: [...failures, ...inFacts] };
  };

  const done = (p: Passed, reviewRounds: number, removed: RemovedSentence[]): DraftFixLogEntryResult => ({
    key: facts.key,
    path: entryPath(facts.key),
    text: p.text,
    title: p.writing.title.trim(),
    slug: slugFromTitle(p.writing.title.trim()),
    attempts,
    reviewRounds,
    removed,
    usage,
  });

  function withhold(reason: string, notes: ReviewProblem[], reviewRounds: number): never {
    throw ApplicationFailure.nonRetryable(`${facts!.key}: the entry is withheld: ${reason}`, FIX_LOG_WITHHELD, {
      reason,
      notes,
      attempts,
      reviewRounds,
      usage,
    });
  }

  const finish = async (p: Passed, reviewRounds: number, notes: ReviewProblem[]): Promise<DraftFixLogEntryResult> => {
    if (notes.length === 0) return done(p, reviewRounds, []);
    const unreadable = notes.filter((n) => n.rule === UNREAD_REVIEW_RULE);
    if (unreadable.length > 0) withhold(`the review could not be read: ${unreadable.map((n) => n.reason).join('; ')}`, notes, reviewRounds);
    const removal = removeObjected(p.writing, notes);
    if ('withheld' in removal) withhold(removal.withheld, notes, reviewRounds);
    const { data, text } = build(removal.writing);
    const failures = checkEntry(text, input.taken, { newEntry: true });
    const unknown = await unknownWords(entryPath(facts.key), text, input.spelling);
    if (unknown.length > 0) failures.push(writerSpelling(unknown));
    if (failures.length > 0) {
      withhold(`the draft fails after the removal: ${failures.map((f) => `${f.rule}: ${f.reason}`).join('; ')}`, notes, reviewRounds);
    }
    return done({ writing: removal.writing, text, facts: factsOf(data) }, reviewRounds, removal.removed);
  };

  const first = await writeRound();
  if ('failures' in first) {
    const why = first.unmendable ? 'the draft cannot pass' : `the draft still fails after ${FIX_LOG_MAX_ATTEMPTS} attempts`;
    throw ApplicationFailure.nonRetryable(
      `${facts.key}: ${why}: ${first.failures.map((f) => `${f.rule}: ${f.reason}`).join('; ')}`,
      'FixLogEntryInvalid',
      { attempts, usage, failures: first.failures },
    );
  }

  let current = first.passed;
  for (let round = 1; ; round++) {
    deps.onReview?.(round);
    const verdict = await review(reviewSystem, [{ role: 'user', content: reviewPrompt(input, current.facts, current.writing) }], {
      signal: deps.signal,
    });
    addUsage(usage.reviewer, verdict.usage);
    const problems = parseReview(verdict.text);
    const toMend = mendable(problems, current.writing, current.facts);
    const unreadable = problems.filter((p) => p.rule === UNREAD_REVIEW_RULE);
    if (toMend.length === 0 && unreadable.length === 0) return done(current, round, []);
    if (round >= FIX_LOG_REVIEW_ROUNDS) return finish(current, round, [...unreadable, ...toMend]);
    if (toMend.length === 0) continue;

    messages.push({ role: 'user', content: reviewCorrection(toMend) });
    const next = await writeRound();
    if ('failures' in next) return finish(current, round, toMend);
    current = next.passed;
  }
}
