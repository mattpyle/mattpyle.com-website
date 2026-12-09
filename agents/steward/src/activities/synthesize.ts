import {
  MECHANICAL_PASSES,
  worstVerdict,
  verdictRank,
  type DraftSnapshot,
  type PassResult,
  type PatchProposal,
  type ReviewMode,
  type ReviewReport,
  type Verdict,
} from '../lib/report.js';
import { timed } from '../lib/logger.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { SITE_DIR } from '../config.js';
import { annotateDispositions, type DictionaryProposal } from '../lib/dispositions.js';

export interface SynthesizeInput {
  snapshot: DraftSnapshot;
  passes: PassResult[];
  workflowId: string;
  runId: string;
  mode?: ReviewMode;
}

function clampSeverities(passes: PassResult[]): PassResult[] {
  return passes.map((p) => {
    if (MECHANICAL_PASSES.includes(p.pass)) return p;
    const findings = p.findings.map((f) =>
      f.severity === 'block' ? { ...f, severity: 'flag' as Verdict } : f,
    );
    return { ...p, findings, verdict: worstVerdict(findings.map((f) => f.severity)) };
  });
}

function pluralize(n: number, word: string): string {
  if (n === 1) return `${n} ${word}`;
  const plural = /(s|x|z|ch|sh)$/.test(word) ? `${word}es` : `${word}s`;
  return `${n} ${plural}`;
}

export function templateSummary(passes: PassResult[], overall: Verdict, patches: PatchProposal[]): string {
  const all = passes.flatMap((p) => p.findings);
  const blocks = all.filter((f) => f.severity === 'block').length;
  const flags = all.filter((f) => f.severity === 'flag').length;

  const notes = all.filter((f) => f.severity === 'pass').length;

  const lead =
    overall === 'block'
      ? `BLOCK — ${pluralize(blocks, 'blocking finding')} must be resolved before publish.`
      : overall === 'flag'
        ? `FLAG — nothing blocks publish, but ${pluralize(flags, 'finding')} want a human look.`
        : notes > 0
          ? `PASS — nothing to fix; ${pluralize(notes, 'note')} for information.`
          : 'PASS — no findings.';

  const byPass = passes
    .map((p) => `${p.pass}: ${p.verdict} (${pluralize(p.findings.length, 'finding')})`)
    .join('; ');

  const patchLine = patches.length
    ? ` ${pluralize(patches.length, 'patch')} proposed.`
    : ' No patches proposed.';

  return `${lead} ${byPass}.${patchLine}`;
}

function orderFindings(passes: PassResult[]): PassResult[] {
  return passes.map((p) => ({
    ...p,
    findings: [...p.findings].sort(
      (a, b) =>
        verdictRank(b.severity) - verdictRank(a.severity) ||
        (a.file ?? '').localeCompare(b.file ?? '') ||
        (a.line ?? 0) - (b.line ?? 0),
    ),
  }));
}

export function dedupePatches(passes: PassResult[]): PatchProposal[] {
  const byKey = new Map<string, PatchProposal>();
  const order: string[] = [];

  for (const p of passes) {
    for (const patch of p.patches ?? []) {
      const key = JSON.stringify([patch.file, patch.oldText, patch.newText]);
      const seen = byKey.get(key);
      if (seen) {
        if (!seen.sourcePasses!.includes(p.pass)) seen.sourcePasses!.push(p.pass);
        continue;
      }
      byKey.set(key, { ...patch, sourcePasses: [p.pass] });
      order.push(key);
    }
  }

  return order.map((key, i) => ({ ...byKey.get(key)!, id: `patch-${i + 1}` }));
}

async function annotateUnknownWords(passes: PassResult[], file: string): Promise<PassResult[]> {
  const proposals = passes.flatMap((p) => {
    const raw = p.metrics?.dictionaryProposals;
    return Array.isArray(raw) ? (raw as DictionaryProposal[]) : [];
  });

  let text = '';
  try {
    text = await fs.readFile(path.join(SITE_DIR, file), 'utf8');
  } catch {
  }

  return annotateDispositions(passes, text, proposals);
}

export async function synthesizeReport(input: SynthesizeInput): Promise<ReviewReport> {
  const { result } = await timed('synthesizeReport', async () => {
    const passes = await annotateUnknownWords(
      orderFindings(clampSeverities(input.passes)),
      input.snapshot.file,
    );
    const overall = worstVerdict(passes.map((p) => p.verdict));

    const patches = dedupePatches(passes);

    return {
      schemaVersion: 1,
      slug: input.snapshot.slug,
      collection: input.snapshot.collection ?? 'writing',
      mode: input.mode ?? 'gate',
      draft: input.snapshot.frontmatter?.draft === true,
      file: input.snapshot.file,
      contentSha256: input.snapshot.contentSha256,
      reviewedAt: new Date().toISOString(),
      workflowId: input.workflowId,
      runId: input.runId,
      passes: passes.map(({ patches: _drop, ...rest }) => rest),
      patches,
      overall,
      summary: templateSummary(passes, overall, patches),
      human: {},
      publish: {},
    } satisfies ReviewReport;
  });
  return result;
}
