import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spellCheckDocument, readConfigFile, clearCachedFiles } from 'cspell-lib';
import type { CSpellSettings } from 'cspell-lib';
import { CSPELL_CONFIG, SITE_DIR } from '../config.js';
import type { PassResult, Finding, PatchProposal } from '../lib/report.js';
import { worstVerdict } from '../lib/report.js';
import { timed } from '../lib/logger.js';

export function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = cur;
  }
  return prev[n];
}

export function pickSuggestion(
  word: string,
  suggestions: { word: string; isPreferred?: boolean }[],
): string | null {
  const preferred = suggestions.find((s) => s.isPreferred);
  if (preferred) return preferred.word;
  if (suggestions.length === 0) return null;
  const scored = suggestions.map((s) => ({ word: s.word, d: editDistance(word, s.word) }));
  const min = Math.min(...scored.map((s) => s.d));
  if (min > 2) return null;
  const winners = scored.filter((s) => s.d === min);
  return winners.length === 1 ? winners[0].word : null;
}

async function loadSettings(): Promise<CSpellSettings> {
  await clearCachedFiles();
  const loaded = await readConfigFile(CSPELL_CONFIG);
  const settings = (loaded as { settings?: CSpellSettings }).settings ?? (loaded as CSpellSettings);
  if (!settings.words?.length) {
    throw new Error(
      `The shared dictionary loaded with no words (${CSPELL_CONFIG}). Refusing to run: an empty dictionary manufactures block findings against correct prose. ` +
        `Note that cspell's \`import:\` key is NOT resolved by readConfigFile — if this file was changed to import its wordlist instead of declaring it inline, that is the cause.`,
    );
  }
  return settings;
}

export async function runCspell(file: string): Promise<PassResult> {
  const { result, startedAt, durationMs } = await timed('runCspell', async () => {
    const abs = path.join(SITE_DIR, file);
    const text = await fs.readFile(abs, 'utf8');
    const settings = await loadSettings();

    const checked = await spellCheckDocument(
      { uri: pathToFileURL(abs).href, text, languageId: 'markdown' },
      { generateSuggestions: true, noConfigSearch: true },
      { ...settings, language: settings.language ?? 'en' },
    );

    const findings: Finding[] = [];
    const patches: PatchProposal[] = [];
    let n = 0;
    for (const issue of checked.issues) {
      n += 1;
      const id = `cspell-${n}`;
      const suggestions = (issue.suggestionsEx ?? []).map((s) => ({
        word: s.word,
        isPreferred: s.isPreferred,
      }));
      const pick = pickSuggestion(issue.text, suggestions);
      const line = text.slice(0, issue.offset).split('\n').length;
      findings.push({
        id,
        pass: 'cspell',
        severity: pick ? 'block' : 'flag',
        message: pick
          ? `"${issue.text}" — did you mean "${pick}"?`
          : `"${issue.text}" is not in the dictionary${
              suggestions.length ? ` (suggestions: ${suggestions.slice(0, 3).map((s) => s.word).join(', ')})` : ''
            }. Fix it, or add it to cspell.shared.yaml (\`steward dict-add\`) if it is jargon.`,
        file,
        line,
        excerpt: (issue.line?.text ?? issue.text).trim().slice(0, 200),
      });
      if (pick) {
        patches.push({
          id: `patch-${patches.length + 1}`,
          findingId: id,
          file,
          oldText: issue.text,
          newText: pick,
          rationale: `cspell: "${issue.text}" is not a word; "${pick}" is the unambiguous correction.`,
          source: 'mechanical',
        });
      }
    }

    return { findings, patches };
  });

  return {
    pass: 'cspell',
    verdict: worstVerdict(result.findings.map((f) => f.severity)),
    findings: result.findings,
    patches: result.patches,
    startedAt,
    durationMs,
    toolVersion: `cspell-lib ${await cspellVersion()}`,
  };
}

async function cspellVersion(): Promise<string> {
  try {
    const pkgUrl = new URL('../../node_modules/cspell-lib/package.json', import.meta.url);
    return JSON.parse(await fs.readFile(pkgUrl, 'utf8')).version;
  } catch {
    return 'unknown';
  }
}
