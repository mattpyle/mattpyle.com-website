import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ApplicationFailure } from '@temporalio/activity';
import { clearCachedFiles, spellCheckDocument } from 'cspell-lib';

export const SPELLING_CONFIG_PATH = 'cspell.json';
export const SPELLING_WORDS_PATH = 'cspell.shared.yaml';

export interface SpellingConfig {
  config: string;
  words: string;
}

export interface UnknownWord {
  word: string;
  field: string;
}

const refuse = (why: string): ApplicationFailure =>
  ApplicationFailure.nonRetryable(`The site's spell check configuration did not load, so no entry can be checked: ${why}`, 'FixLogSpellingUnreadable');

function fieldAt(text: string, offset: number): string {
  let field = 'story';
  let fences = 0;
  for (const line of text.slice(0, offset + 1).split('\n')) {
    if (line === '---') {
      fences++;
      if (fences === 2) return 'story';
      continue;
    }
    field = line.match(/^(\w+):/)?.[1] ?? field;
  }
  return field;
}

export async function unknownWords(entryPath: string, text: string, spelling: SpellingConfig): Promise<UnknownWord[]> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-cspell-'));
  try {
    await fs.writeFile(path.join(dir, SPELLING_CONFIG_PATH), spelling.config, 'utf8');
    await fs.writeFile(path.join(dir, SPELLING_WORDS_PATH), spelling.words, 'utf8');
    const result = await spellCheckDocument(
      { uri: pathToFileURL(path.join(dir, entryPath)).href, text, languageId: 'markdown' },
      { configFile: path.join(dir, SPELLING_CONFIG_PATH), noConfigSearch: true, generateSuggestions: false },
      {},
    );
    const errors = [
      ...(result.errors ?? []).map((e) => e.message),
      ...(result.configErrors ?? []).map((e) => e.error.message),
      ...[...(result.dictionaryErrors ?? [])].map(([name, list]) => `the dictionary "${name}": ${list.map((e) => e.message).join('; ')}`),
    ];
    if (errors.length > 0) throw refuse([...new Set(errors)].join('; '));
    if (!result.checked) throw refuse(`it does not check ${entryPath}`);
    if (!result.settingsUsed.words?.length) throw refuse(`${SPELLING_WORDS_PATH} gave no words`);

    const found = new Map<string, UnknownWord>();
    for (const issue of result.issues) {
      const field = fieldAt(text, issue.offset);
      found.set(`${field} ${issue.text}`, { word: issue.text, field });
    }
    return [...found.values()];
  } finally {
    await clearCachedFiles();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export function listWords(words: readonly UnknownWord[]): string {
  return words.map((w) => `"${w.word}" (${w.field === 'changes' ? "changes: the pull request's title" : w.field})`).join(', ');
}
