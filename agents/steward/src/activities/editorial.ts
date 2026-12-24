import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { SITE_DIR } from '../config.js';
import { callRubric, loadRubric, withLineNumbers, type RubricSend } from '../lib/llm.js';
import type { Finding, PassKind, PassResult, PatchProposal, Verdict } from '../lib/report.js';
import { worstVerdict } from '../lib/report.js';
import { log, timed } from '../lib/logger.js';
import { TellCategory, TELL_CATEGORIES } from '../lib/tells.js';
import { withOptionalHeartbeat } from './heartbeat.js';

export const ClaimsCategory = z.enum([
  'overclaiming',
  'unsupported',
  'buried_lede',
  'answer_first',
  'self_containment',
  'contradiction',
]);

export const ClaimsFinding = z.object({
  category: ClaimsCategory,
  line: z.number(),
  excerpt: z.string(),
  message: z.string(),
  evidence: z.string(),
});

export const ClaimsPatch = z.object({
  line: z.number(),
  oldText: z.string(),
  newText: z.string(),
  rationale: z.string(),
});

export const DictionaryProposal = z.object({
  word: z.string(),
  disposition: z.enum(['proper_noun', 'typo']),
  reason: z.string(),
});

export const ClaimsStructureResponse = z.object({
  findings: z.array(ClaimsFinding),
  patches: z.array(ClaimsPatch).default([]),
  dictionaryProposals: z.array(DictionaryProposal).default([]),
});
export type ClaimsStructureResponse = z.infer<typeof ClaimsStructureResponse>;

export function clampSeverity(severity: Verdict): Verdict {
  return severity === 'block' ? 'flag' : severity;
}

function tokenCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

export interface PatchSizeVerdict {
  accepted: boolean;
  tokenDelta: number;
  lengthDelta: number;
  reason?: string;
}

export function judgePatchSize(oldText: string, newText: string): PatchSizeVerdict {
  const tokenDelta = Math.abs(tokenCount(newText) - tokenCount(oldText));
  const lengthDelta = Math.abs(newText.length - oldText.length);

  if (tokenDelta > 3) {
    return {
      accepted: false,
      tokenDelta,
      lengthDelta,
      reason: `changes ${tokenDelta} tokens (limit 3)`,
    };
  }
  if (lengthDelta > 20) {
    return {
      accepted: false,
      tokenDelta,
      lengthDelta,
      reason: `changes ${lengthDelta} characters (limit 20)`,
    };
  }
  return { accepted: true, tokenDelta, lengthDelta };
}

export {
  TellCategory,
  TELL_CATEGORIES,
  FORMAT_DRIVEN_TELLS,
  VOICE_DRIVEN_TELLS,
  UNCLASSIFIED_TELLS,
} from '../lib/tells.js';
import { computeDeterministicTells, LLM_JUDGED_TELLS } from '../lib/tells.js';

export const AiTellFinding = z.object({
  category: TellCategory,
  line: z.number(),
  excerpt: z.string(),
  message: z.string(),
  evidence: z.string(),
});

export const AiTellsResponse = z.object({
  aiLikenessScore: z.number(),
  findings: z.array(AiTellFinding),
  patches: z.array(z.unknown()).default([]),
});
export type AiTellsResponse = z.infer<typeof AiTellsResponse>;

export interface AiTellsMapped {
  findings: Finding[];
  patches: PatchProposal[];
  aiLikenessScore: number;
  tellCounts: Record<TellCategory, number>;
  droppedPatches: number;
}

export function mapAiTellsResponse(
  response: AiTellsResponse,
  file: string,
  text: string,
): AiTellsMapped {
  const findings: Finding[] = [];

  const tellCounts = Object.fromEntries(TELL_CATEGORIES.map((c) => [c, 0])) as Record<
    TellCategory,
    number
  >;

  computeDeterministicTells(text).forEach((f) => {
    tellCounts[f.category] += 1;
  });

  response.findings
    .filter((f) => (LLM_JUDGED_TELLS as readonly string[]).includes(f.category))
    .forEach((f, i) => {
      tellCounts[f.category] += 1;
      findings.push({
        id: `ai-tells-llm-${i + 1}`,
        pass: 'ai_tells',
        severity: clampSeverity('flag'),
        message: `${f.category}: ${f.message}`,
        file,
        line: f.line,
        excerpt: f.excerpt.slice(0, 200),
        evidence: f.evidence,
      });
    });

  return {
    findings,
    patches: [],
    aiLikenessScore: clampScore(response.aiLikenessScore),
    tellCounts,
    droppedPatches: response.patches.length,
  };
}

export function clampScore(score: number): number {
  if (!Number.isFinite(score)) return 0;
  return Math.min(100, Math.max(0, score));
}


export const EprimeSuggestion = z.object({
  line: z.number(),
  original: z.string(),
  suggestion: z.string(),
  reason: z.string(),
});

export const EprimeAlternativesResponse = z.object({
  suggestions: z.array(EprimeSuggestion).default([]),
  patches: z.array(z.unknown()).default([]),
});
export type EprimeAlternativesResponse = z.infer<typeof EprimeAlternativesResponse>;

export const EPRIME_MAX_SUGGESTIONS = 5;

export const EPRIME_SUGGESTION_LIMIT = 50;

export function resolveMaxSuggestions(requested?: number): number {
  if (requested === undefined || !Number.isFinite(requested)) return EPRIME_MAX_SUGGESTIONS;
  return Math.min(EPRIME_SUGGESTION_LIMIT, Math.max(1, Math.floor(requested)));
}

const EPRIME_CONTEXT_LINES = 1;

export function buildEprimePayload(text: string, findings: Finding[]): string {
  const numbered = withLineNumbers(text).split('\n');

  const wanted = new Set<number>();
  for (const f of findings) {
    if (typeof f.line !== 'number') continue;
    for (let l = f.line - EPRIME_CONTEXT_LINES; l <= f.line + EPRIME_CONTEXT_LINES; l++) {
      if (l >= 1 && l <= numbered.length) wanted.add(l);
    }
  }

  const lines = [...wanted].sort((a, b) => a - b);
  const out: string[] = [];
  let previous = 0;
  for (const line of lines) {
    if (previous && line > previous + 1) out.push('...');
    out.push(numbered[line - 1]);
    previous = line;
  }
  return out.join('\n');
}

export function buildEprimeRequest(
  text: string,
  findings: Finding[],
  maxSuggestions: number,
): string {
  return (
    `Aim for ${maxSuggestions} suggestions, ordered by how much the rewrite improves the prose. ` +
    `That is a target, not a ceiling to stay under; return fewer only if the post genuinely ` +
    `offers fewer. This count replaces any number named in your instructions.\n\n` +
    buildEprimePayload(text, findings)
  );
}

export interface EprimeAlternativesMapped {
  findings: Finding[];
  returned: number;
  capped: number;
  rejectedWorseTells: number;
  rejectedNotFound: number;
  rejectedNoOp: number;
  droppedPatches: number;
}

function locateOriginal(lines: string[], citedLine: number, original: string): number | null {
  const needle = original.trim();
  if (!needle) return null;
  for (const offset of [0, -1, 1]) {
    const candidate = citedLine + offset;
    if (candidate < 1 || candidate > lines.length) continue;
    if (lines[candidate - 1].includes(needle)) return candidate;
  }
  return null;
}

export function mapEprimeAlternativesResponse(
  response: EprimeAlternativesResponse,
  file: string,
  text: string,
  maxSuggestions: number = EPRIME_MAX_SUGGESTIONS,
): EprimeAlternativesMapped {
  const lines = text.split('\n');
  const kept: { line: number; original: string; suggestion: string; reason: string }[] = [];
  let rejectedWorseTells = 0;
  let rejectedNotFound = 0;
  let rejectedNoOp = 0;

  for (const s of response.suggestions) {
    const original = s.original.trim();
    const suggestion = s.suggestion.trim();

    if (!suggestion || suggestion === original) {
      rejectedNoOp += 1;
      continue;
    }

    const line = locateOriginal(lines, s.line, original);
    if (line === null) {
      rejectedNotFound += 1;
      continue;
    }

    if (computeDeterministicTells(suggestion).length > computeDeterministicTells(original).length) {
      rejectedWorseTells += 1;
      continue;
    }

    kept.push({ line, original, suggestion, reason: s.reason.trim() });
  }

  const limit = resolveMaxSuggestions(maxSuggestions);
  const capped = Math.max(0, kept.length - limit);
  const surviving = kept.slice(0, limit);

  const findings: Finding[] = surviving.map((s, i) => ({
    id: `eprime-alt-${i + 1}`,
    pass: 'eprime_alternatives',
    severity: clampSeverity('flag'),
    message: `E-Prime alternative: ${s.reason}`,
    file,
    line: s.line,
    excerpt: s.original.slice(0, 200),
    evidence: `Suggested rewrite: "${s.suggestion}". Advisory only; this is your call, and nothing here can be applied automatically.`,
  }));

  return {
    findings,
    returned: response.suggestions.length,
    capped,
    rejectedWorseTells,
    rejectedNotFound,
    rejectedNoOp,
    droppedPatches: response.patches.length,
  };
}

export interface EprimeAlternativesInput {
  file: string;
  eprimeFindings: Finding[];
  maxSuggestions?: number;
}

export async function eprimeAlternativesPass(
  input: EprimeAlternativesInput,
  options: EditorialPassOptions = {},
): Promise<PassResult> {
  return withOptionalHeartbeat(
    'eprime-alternatives pass',
    (ctx) => runEprimeAlternativesPass(input, options, ctx?.cancellationSignal),
    options.heartbeatMs,
  );
}

async function runEprimeAlternativesPass(
  input: EprimeAlternativesInput,
  options: EditorialPassOptions,
  signal: AbortSignal | undefined,
): Promise<PassResult> {
  const limit = resolveMaxSuggestions(input.maxSuggestions);

  const { result, startedAt, durationMs } = await timed('eprimeAlternativesPass', async () => {
    const rubric = await loadRubric('eprime-alternatives');
    const text = await fs.readFile(path.join(SITE_DIR, input.file), 'utf8');

    const { data, model, attempts } = await callRubric({
      rubric,
      userContent: buildEprimeRequest(text, input.eprimeFindings, limit),
      schema: EprimeAlternativesResponse,
      send: options.send,
      signal,
    });

    return {
      mapped: mapEprimeAlternativesResponse(data, input.file, text, limit),
      rubric,
      model,
      attempts,
    };
  });

  log.info(
    {
      file: input.file,
      eprimeInstances: input.eprimeFindings.length,
      maxSuggestions: limit,
      returned: result.mapped.returned,
      kept: result.mapped.findings.length,
      capped: result.mapped.capped,
      rejectedWorseTells: result.mapped.rejectedWorseTells,
      rejectedNotFound: result.mapped.rejectedNotFound,
      rejectedNoOp: result.mapped.rejectedNoOp,
    },
    'eprime-alternatives pass complete',
  );

  return {
    pass: 'eprime_alternatives',
    verdict: worstVerdict(result.mapped.findings.map((f) => f.severity)),
    findings: result.mapped.findings,
    patches: [],
    startedAt,
    durationMs,
    rubric: {
      path: result.rubric.path,
      sha256: result.rubric.sha256,
      model: result.model,
    },
    metrics: {
      validationAttempts: result.attempts,
      eprimeInstances: input.eprimeFindings.length,
      maxSuggestions: limit,
      suggestionsReturned: result.mapped.returned,
      suggestionsCapped: result.mapped.capped,
      rejectedWorseTells: result.mapped.rejectedWorseTells,
      rejectedNotFound: result.mapped.rejectedNotFound,
      rejectedNoOp: result.mapped.rejectedNoOp,
      droppedPatches: result.mapped.droppedPatches,
    },
  };
}

const RUBRIC_TO_PASS: Record<string, PassKind> = {
  'claims-structure': 'claims_structure',
  'ai-tells': 'ai_tells',
};

export interface EditorialPassOptions {
  send?: RubricSend;
  heartbeatMs?: number;
}

const JUDGMENT_CATEGORIES: ReadonlySet<string> = new Set([
  'overclaiming',
  'unsupported',
  'buried_lede',
  'answer_first',
  'self_containment',
  'contradiction',
]);

export function mapClaimsResponse(
  response: ClaimsStructureResponse,
  file: string,
): { findings: Finding[]; patches: PatchProposal[] } {
  const findings: Finding[] = [];
  const patches: PatchProposal[] = [];

  const judgmentLines = new Set<number>();
  const judgmentExcerpts: string[] = [];
  for (const f of response.findings) {
    if (!JUDGMENT_CATEGORIES.has(f.category)) continue;
    judgmentLines.add(f.line);
    if (f.excerpt.trim()) judgmentExcerpts.push(f.excerpt.trim());
  }

  const touchesJudgment = (p: { line: number; oldText: string }): boolean => {
    if (judgmentLines.has(p.line)) return true;
    const old = p.oldText.trim();
    if (!old) return false;
    return judgmentExcerpts.some((ex) => ex.includes(old) || old.includes(ex));
  };

  response.findings.forEach((f, i) => {
    findings.push({
      id: `claims-${i + 1}`,
      pass: 'claims_structure',
      severity: clampSeverity('flag'),
      message: `${f.category.replace(/_/g, ' ')}: ${f.message}`,
      file,
      line: f.line,
      excerpt: f.excerpt.slice(0, 200),
      evidence: f.evidence,
    });
  });

  response.patches.forEach((p, i) => {
    if (p.oldText === p.newText) return;

    if (touchesJudgment(p)) {
      findings.push({
        id: `claims-judgment-patch-${i + 1}`,
        pass: 'claims_structure',
        severity: clampSeverity('flag'),
        message: `Suggested edit was refused because it rewrites prose the model itself flagged as an editorial judgment, not a mechanical defect. ${p.rationale}`,
        file,
        line: p.line,
        excerpt: p.oldText.slice(0, 200),
        evidence: `The model proposed replacing this with: "${p.newText}". Rewriting a claim the model flagged as overclaiming, unsupported, or contradictory is an editorial act, and Steward never makes those automatically (design rule 1) — however small the edit. Decide this one yourself.`,
      });
      return;
    }

    const verdict = judgePatchSize(p.oldText, p.newText);
    if (verdict.accepted) {
      const findingId = `claims-patch-${i + 1}`;
      findings.push({
        id: findingId,
        pass: 'claims_structure',
        severity: clampSeverity('flag'),
        message: `mechanical fix: ${p.rationale}`,
        file,
        line: p.line,
        excerpt: p.oldText.slice(0, 200),
      });
      patches.push({
        id: `patch-${patches.length + 1}`,
        findingId,
        file,
        oldText: p.oldText,
        newText: p.newText,
        rationale: p.rationale,
        source: 'editorial',
      });
      return;
    }

    findings.push({
      id: `claims-oversized-${i + 1}`,
      pass: 'claims_structure',
      severity: clampSeverity('flag'),
      message: `Suggested edit was too large to apply automatically (${verdict.reason}) and is recorded as a suggestion only. ${p.rationale}`,
      file,
      line: p.line,
      excerpt: p.oldText.slice(0, 200),
      evidence: `The model proposed replacing this with: "${p.newText}". Editorial patches are limited to mechanical-class edits (<= 3 tokens, <= 20 characters) — anything larger is a prose rewrite, which Steward never applies automatically.`,
    });
  });

  return { findings, patches };
}

export async function editorialPass(
  file: string,
  rubricName: string,
  options: EditorialPassOptions = {},
): Promise<PassResult> {
  return withOptionalHeartbeat(
    `editorial pass: ${rubricName}`,
    (ctx) => runEditorialPass(file, rubricName, options, ctx?.cancellationSignal),
    options.heartbeatMs,
  );
}

async function runEditorialPass(
  file: string,
  rubricName: string,
  options: EditorialPassOptions,
  signal: AbortSignal | undefined,
): Promise<PassResult> {
  const pass = RUBRIC_TO_PASS[rubricName];
  if (!pass) throw new Error(`Unknown rubric "${rubricName}".`);

  if (rubricName === 'ai-tells') return aiTellsPass(file, options, signal);

  const { result, startedAt, durationMs } = await timed('editorialPass', async () => {
    const rubric = await loadRubric(rubricName);
    const text = await fs.readFile(path.join(SITE_DIR, file), 'utf8');

    const { data, model, attempts } = await callRubric({
      rubric,
      userContent: withLineNumbers(text),
      schema: ClaimsStructureResponse,
      send: options.send,
      signal,
    });

    return {
      ...mapClaimsResponse(data, file),
      dictionaryProposals: data.dictionaryProposals,
      rubric,
      model,
      attempts,
    };
  });

  return {
    pass,
    verdict: worstVerdict(result.findings.map((f) => f.severity)),
    findings: result.findings,
    patches: result.patches,
    startedAt,
    durationMs,
    rubric: {
      path: result.rubric.path,
      sha256: result.rubric.sha256,
      model: result.model,
    },
    metrics: {
      validationAttempts: result.attempts,
      dictionaryProposals: result.dictionaryProposals,
    },
  };
}

async function aiTellsPass(file: string, options: EditorialPassOptions, signal: AbortSignal | undefined): Promise<PassResult> {
  const { result, startedAt, durationMs } = await timed('editorialPass', async () => {
    const rubric = await loadRubric('ai-tells');
    const text = await fs.readFile(path.join(SITE_DIR, file), 'utf8');

    const { data, model, attempts } = await callRubric({
      rubric,
      userContent: withLineNumbers(text),
      schema: AiTellsResponse,
      send: options.send,
      signal,
    });

    return { mapped: mapAiTellsResponse(data, file, text), rubric, model, attempts };
  });

  return {
    pass: 'ai_tells',
    verdict: worstVerdict(result.mapped.findings.map((f) => f.severity)),
    findings: result.mapped.findings,
    patches: result.mapped.patches,
    startedAt,
    durationMs,
    rubric: {
      path: result.rubric.path,
      sha256: result.rubric.sha256,
      model: result.model,
    },
    metrics: {
      validationAttempts: result.attempts,
      aiLikenessScore: result.mapped.aiLikenessScore,
      tellCounts: result.mapped.tellCounts,
      droppedPatches: result.mapped.droppedPatches,
    },
  };
}
