import type { Finding, PassResult } from './report.js';

export type Disposition = 'proper_noun' | 'typo';

export interface DictionaryProposal {
  word: string;
  disposition: Disposition;
  reason: string;
}

const UNKNOWN_RE = /^"([^"]+)" is not in the dictionary/;

export function unknownWordOf(finding: Finding): string | null {
  if (finding.pass !== 'cspell') return null;
  return UNKNOWN_RE.exec(finding.message)?.[1] ?? null;
}

export function fallbackDisposition(word: string, postText: string): DictionaryProposal {
  const midSentence = midSentenceCapital(word, postText);
  if (/^[A-Z]/.test(word) && midSentence) {
    return {
      word,
      disposition: 'proper_noun',
      reason: 'capitalised mid-sentence, where the position does not explain the capital',
    };
  }
  return {
    word,
    disposition: 'typo',
    reason: 'no evidence it is a name; defaulting to typo so a human looks before it is admitted',
  };
}

function midSentenceCapital(word: string, postText: string): boolean {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(.{0,40}?)\\b${escaped}\\b`, 'g');
  for (const m of postText.matchAll(re)) {
    const before = m[1];
    if (/(^|[\n\r])\s*[#>\-*\d.]*\s*$/.test(before)) continue;
    if (/[.!?]\s+$/.test(before)) continue;
    if (before.trim() === '') continue;
    return true;
  }
  return false;
}

export function annotateDispositions(
  passes: PassResult[],
  postText: string,
  proposals: DictionaryProposal[],
): PassResult[] {
  const byWord = new Map(proposals.map((p) => [p.word.toLowerCase(), p]));

  return passes.map((pass) => {
    if (pass.pass !== 'cspell') return pass;
    return {
      ...pass,
      findings: pass.findings.map((finding) => {
        const word = unknownWordOf(finding);
        if (!word) return finding;
        const proposal = byWord.get(word.toLowerCase()) ?? fallbackDisposition(word, postText);
        const label =
          proposal.disposition === 'proper_noun'
            ? `likely proper noun (suggest \`steward dict-add ${word}\`)`
            : 'likely typo';
        return {
          ...finding,
          message: `${finding.message} — ${label}: ${proposal.reason}`,
        };
      }),
    };
  });
}
