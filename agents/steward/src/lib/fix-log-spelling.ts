import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ApplicationFailure } from '@temporalio/activity';
import { clearCachedFiles, spellCheckDocument } from 'cspell-lib';

/**
 * The site's spell check, run on a drafted fix log entry before Steward commits it. CI's
 * `Spell check (cspell)` runs the same engine on the committed file.
 *
 * AGREEMENT WITH CI. The caller passes the text of the site's `cspell.json` and of the
 * dictionary it imports, read from `master`. Both are written to an empty folder, and the
 * entry is checked at its repository path under it, so the override for fix entries
 * applies by the same glob. `cspell-lib` is pinned to the version the site's `cspell`
 * command runs. `tests/lib/fix-log-spelling.test.ts` holds both against the command.
 *
 * FAILS CLOSED. The folder has no `node_modules` and no other site file. A configuration
 * that names something missing there would check with less than CI does, so any load
 * error, and a dictionary with no words, is a non-retryable failure and no entry passes.
 */

/** The configuration CI reads, and the one file it imports. Repository-relative. */
export const SPELLING_CONFIG_PATH = 'cspell.json';
export const SPELLING_WORDS_PATH = 'cspell.shared.yaml';

/** The two files' text. */
export interface SpellingConfig {
  config: string;
  words: string;
}

export interface UnknownWord {
  word: string;
  /** The entry's top-level frontmatter key that holds it, or `story`. */
  field: string;
}

const refuse = (why: string): ApplicationFailure =>
  ApplicationFailure.nonRetryable(`The site's spell check configuration did not load, so no entry can be checked: ${why}`, 'FixLogSpellingUnreadable');

/** The field at `offset` of an entry file: a frontmatter key starts its line, and the story follows the second `---`. */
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

/** The words of `text` that the site's spell check refuses in a file at `entryPath`, each once per field. */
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
    // A new folder per call, so nothing cached for it is read again, and the worker is long-lived.
    await clearCachedFiles();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** `"unpassed" (story), "refacrtor" (lead)`: each word and the field that holds it. */
export function listWords(words: readonly UnknownWord[]): string {
  return words.map((w) => `"${w.word}" (${w.field === 'changes' ? "changes: the pull request's title" : w.field})`).join(', ');
}
