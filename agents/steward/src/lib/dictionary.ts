import fs from 'node:fs/promises';
import { CSPELL_CONFIG } from '../config.js';

const SECTION_HEADING = '  # --- Added via `steward dict-add` ---';
const SECTION_NOTE =
  '  # Machine-appended, human-approved. Kept sorted within this section; the\n' +
  '  # curated groups above are hand-maintained and deliberately not re-sorted.';

export interface AddWordResult {
  word: string;
  added: boolean;
  configPath: string;
}

export async function addWord(rawWord: string): Promise<AddWordResult> {
  const word = rawWord.trim();
  if (!word || /\s/.test(word)) {
    throw new Error(`"${rawWord}" is not a single word. dict-add takes one bare word.`);
  }

  const original = await fs.readFile(CSPELL_CONFIG, 'utf8');
  const lines = original.split(/\r?\n/);
  const eol = original.includes('\r\n') ? '\r\n' : '\n';

  const existing = new Set(
    lines
      .map((l) => /^\s*-\s+(\S+)\s*$/.exec(l)?.[1])
      .filter((w): w is string => Boolean(w))
      .map((w) => w.toLowerCase()),
  );
  if (existing.has(word.toLowerCase())) {
    return { word, added: false, configPath: CSPELL_CONFIG };
  }

  const headingIdx = lines.findIndex((l) => l.trim() === SECTION_HEADING.trim());

  let next: string[];
  if (headingIdx === -1) {
    const body = [...lines];
    while (body.length && body[body.length - 1].trim() === '') body.pop();
    next = [...body, '', SECTION_HEADING, SECTION_NOTE, `  - ${word}`, ''];
  } else {
    let start = headingIdx + 1;
    while (start < lines.length && lines[start].trim().startsWith('#')) start += 1;
    let end = start;
    const entries: string[] = [];
    while (end < lines.length && /^\s*-\s+\S+\s*$/.test(lines[end])) {
      entries.push(lines[end].trim().replace(/^-\s+/, ''));
      end += 1;
    }
    entries.push(word);
    entries.sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
    next = [...lines.slice(0, start), ...entries.map((w) => `  - ${w}`), ...lines.slice(end)];
  }

  await fs.writeFile(CSPELL_CONFIG, next.join(eol), 'utf8');
  return { word, added: true, configPath: CSPELL_CONFIG };
}
