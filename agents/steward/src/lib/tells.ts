import { z } from 'zod';

export const TellCategory = z.enum([
  'NOT_X_BUT_Y',
  'ZINGER_BOLDING',
  'RULE_OF_THREE',
  'EM_DASH_DENSITY',
  'UNIFORM_RHYTHM',
  'HEDGED_SYMMETRY',
  'STOCK_TRANSITIONS',
  'LIST_INFLATION',
]);
export type TellCategory = z.infer<typeof TellCategory>;

export const TELL_CATEGORIES = TellCategory.options;

export const FORMAT_DRIVEN_TELLS: readonly TellCategory[] = [
  'UNIFORM_RHYTHM',
  'RULE_OF_THREE',
  'LIST_INFLATION',
];

export const VOICE_DRIVEN_TELLS: readonly TellCategory[] = [
  'NOT_X_BUT_Y',
  'STOCK_TRANSITIONS',
  'HEDGED_SYMMETRY',
  'ZINGER_BOLDING',
  'EM_DASH_DENSITY',
];

export const UNCLASSIFIED_TELLS: readonly TellCategory[] = [];

export const DETERMINISTIC_TELLS: readonly TellCategory[] = [
  'EM_DASH_DENSITY',
  'STOCK_TRANSITIONS',
  'RULE_OF_THREE',
  'LIST_INFLATION',
  'UNIFORM_RHYTHM',
];

export const LLM_JUDGED_TELLS: readonly TellCategory[] = [
  'NOT_X_BUT_Y',
  'ZINGER_BOLDING',
  'HEDGED_SYMMETRY',
];

export interface DeterministicTellFinding {
  category: TellCategory;
  line: number;
  excerpt: string;
  message: string;
  evidence: string;
}

const EXCERPT_MAX = 200;

function excerptOf(line: string): string {
  return line.trim().slice(0, EXCERPT_MAX);
}

function maskFrontmatter(lines: string[]): string[] {
  if (lines[0]?.trim() !== '---') return lines;
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
  if (end === -1) return lines;
  return lines.map((l, i) => (i <= end ? '' : l));
}

function maskCodeFences(lines: string[]): string[] {
  let inFence = false;
  return lines.map((line) => {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      return '';
    }
    return inFence ? '' : line;
  });
}

function preparedLines(text: string): string[] {
  return maskCodeFences(maskFrontmatter(text.split('\n')));
}

export function findEmDashDensity(text: string): DeterministicTellFinding[] {
  const original = text.split('\n');
  const findings: DeterministicTellFinding[] = [];
  preparedLines(text).forEach((masked, i) => {
    const hits = masked.match(/—/g);
    if (!hits) return;
    for (let k = 0; k < hits.length; k++) {
      findings.push({
        category: 'EM_DASH_DENSITY',
        line: i + 1,
        excerpt: excerptOf(original[i]),
        message: 'em dash (—)',
        evidence: 'Mechanically counted: an em dash character on this line.',
      });
    }
  });
  return findings;
}

const STOCK_TRANSITION_PATTERNS: RegExp[] = [
  /\bmoreover\b/i,
  /\bfurthermore\b/i,
  /\bin today'?s\s+(?:[\w-]+\s+)?landscape\b/i,
  /\blet'?s\s+dive\s+in\b/i,
  /\bthe result\?/i,
];

export function findStockTransitions(text: string): DeterministicTellFinding[] {
  const original = text.split('\n');
  const findings: DeterministicTellFinding[] = [];
  preparedLines(text).forEach((masked, i) => {
    for (const pattern of STOCK_TRANSITION_PATTERNS) {
      if (pattern.test(masked)) {
        findings.push({
          category: 'STOCK_TRANSITIONS',
          line: i + 1,
          excerpt: excerptOf(original[i]),
          message: 'stock transition phrase',
          evidence: `Mechanically matched against the rubric's known phrase list (${pattern.source}).`,
        });
      }
    }
  });
  return findings;
}

const RULE_OF_THREE_PATTERN = /[^,.!?\n]+,\s*[^,.!?\n]+?,?\s+and\s+[^,.!?\n]+/gi;

export function findRuleOfThree(text: string): DeterministicTellFinding[] {
  const original = text.split('\n');
  const findings: DeterministicTellFinding[] = [];
  preparedLines(text).forEach((masked, i) => {
    const matches = masked.match(RULE_OF_THREE_PATTERN);
    if (!matches) return;
    for (const m of matches) {
      findings.push({
        category: 'RULE_OF_THREE',
        line: i + 1,
        excerpt: excerptOf(m),
        message: 'triadic "x, y, and z" construction',
        evidence: 'Mechanically matched: at least one comma-joined item before "and" closes the list.',
      });
    }
  });
  return findings;
}

const LIST_ITEM_PATTERN = /^\s*(?:[-*]|\d+\.)\s+(.+)$/;
const LIST_INFLATION_MIN_WORDS = 8;

export function findListInflation(text: string): DeterministicTellFinding[] {
  const original = text.split('\n');
  const findings: DeterministicTellFinding[] = [];
  preparedLines(text).forEach((masked, i) => {
    const match = LIST_ITEM_PATTERN.exec(masked);
    if (!match) return;
    const item = match[1].trim();
    const words = item.split(/\s+/).filter(Boolean).length;
    if (words >= LIST_INFLATION_MIN_WORDS && /[.!?]$/.test(item)) {
      findings.push({
        category: 'LIST_INFLATION',
        line: i + 1,
        excerpt: excerptOf(original[i]),
        message: 'bulleted list item reads as a full sentence',
        evidence: `Mechanically counted: ${words} words ending in sentence punctuation, inside a list item.`,
      });
    }
  });
  return findings;
}

interface Paragraph {
  startLine: number;
  text: string;
  words: number;
  sentences: number;
}

function paragraphsOf(text: string): Paragraph[] {
  const paragraphs: Paragraph[] = [];
  let buffer: string[] = [];
  let startLine = 0;

  const flush = (): void => {
    if (buffer.length === 0) return;
    const joined = buffer.join(' ');
    paragraphs.push({
      startLine,
      text: joined,
      words: joined.split(/\s+/).filter(Boolean).length,
      sentences: joined.match(/[.!?]+(?=\s|$)/g)?.length || 1,
    });
    buffer = [];
  };

  preparedLines(text).forEach((line, i) => {
    const trimmed = line.trim();
    const isStructural = /^\s*(#{1,6}\s|[-*]\s|\d+\.\s|>)/.test(line);
    if (!trimmed || isStructural) {
      flush();
      return;
    }
    if (buffer.length === 0) startLine = i + 1;
    buffer.push(trimmed);
  });
  flush();

  return paragraphs;
}

function sameShape(a: Paragraph, b: Paragraph): boolean {
  const wordTolerance = Math.max(3, Math.round(Math.max(a.words, b.words) * 0.2));
  return Math.abs(a.words - b.words) <= wordTolerance && Math.abs(a.sentences - b.sentences) <= 1;
}

const UNIFORM_RHYTHM_MIN_RUN = 3;
const UNIFORM_RHYTHM_MIN_WORDS = 5;

export function findUniformRhythm(text: string): DeterministicTellFinding[] {
  const paras = paragraphsOf(text).filter((p) => p.words >= UNIFORM_RHYTHM_MIN_WORDS);
  const findings: DeterministicTellFinding[] = [];
  let runStart = 0;

  for (let i = 1; i <= paras.length; i++) {
    const continuesRun = i < paras.length && sameShape(paras[i], paras[i - 1]);
    if (continuesRun) continue;

    const runLength = i - runStart;
    if (runLength >= UNIFORM_RHYTHM_MIN_RUN) {
      const first = paras[runStart];
      findings.push({
        category: 'UNIFORM_RHYTHM',
        line: first.startLine,
        excerpt: excerptOf(first.text),
        message: `${runLength} consecutive paragraphs of near-identical length and sentence count`,
        evidence: `Mechanically detected: paragraphs starting at line ${first.startLine} run ${runLength} deep within a tolerant word-count and sentence-count band of each other.`,
      });
    }
    runStart = i;
  }

  return findings;
}

export function computeDeterministicTells(text: string): DeterministicTellFinding[] {
  return [
    ...findEmDashDensity(text),
    ...findStockTransitions(text),
    ...findRuleOfThree(text),
    ...findListInflation(text),
    ...findUniformRhythm(text),
  ];
}
