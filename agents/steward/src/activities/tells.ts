import fs from 'node:fs/promises';
import path from 'node:path';
import { SITE_DIR } from '../config.js';
import type { Finding, PassResult } from '../lib/report.js';
import { timed } from '../lib/logger.js';
import { computeDeterministicTells, TELL_CATEGORIES, type TellCategory } from '../lib/tells.js';
import { bodyWordCount, citationMessage, groupTellCitations } from '../lib/tell-citations.js';

export async function tellCitations(file: string): Promise<PassResult> {
  const { result, startedAt, durationMs } = await timed('tellCitations', async () => {
    const text = await fs.readFile(path.join(SITE_DIR, file), 'utf8');
    const raw = computeDeterministicTells(text);
    const words = bodyWordCount(text);

    const findings: Finding[] = raw.map((f, i) => ({
      id: `tell-${i + 1}`,
      pass: 'tell_citations' as const,
      severity: 'pass' as const,
      message: citationMessage(f.category, f.message),
      file,
      line: f.line,
      excerpt: f.excerpt.slice(0, 200),
      evidence: f.evidence,
    }));

    const tellCounts = Object.fromEntries(TELL_CATEGORIES.map((c) => [c, 0])) as Record<
      TellCategory,
      number
    >;
    for (const f of raw) tellCounts[f.category] += 1;

    return { findings, tellCounts, words, groups: groupTellCitations(raw, words) };
  });

  return {
    pass: 'tell_citations',
    verdict: 'pass',
    findings: result.findings,
    patches: [],
    startedAt,
    durationMs,
    metrics: {
      tellCounts: result.tellCounts,
      words: result.words,
      densities: Object.fromEntries(result.groups.map((g) => [g.category, g.per100])),
    },
  };
}
