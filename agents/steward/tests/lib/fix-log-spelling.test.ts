/**
 * Steward's spell check of a fix log entry (`src/lib/fix-log-spelling.ts`) against CI's
 * `Spell check (cspell)`: the site's real `cspell.json` and `cspell.shared.yaml`, the
 * site's `cspell` command run once, and the engine version the lockfile gives each. Then
 * the configurations that cannot load in the checker's empty folder.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ApplicationFailure } from '@temporalio/activity';
import { SPELLING_CONFIG_PATH, SPELLING_WORDS_PATH, unknownWords, type SpellingConfig } from '../../src/lib/fix-log-spelling.js';
import { SPELLING } from './fix-log-fixtures.js';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const rootText = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');
const real = (): SpellingConfig => ({ config: rootText(SPELLING_CONFIG_PATH), words: rootText(SPELLING_WORDS_PATH) });

/** An entry with `sentence` as its story. The `measured` and `before` words are ones the site's override ignores. */
const entry = (sentence: string): string =>
  `---\nkey: MP-950\ntitle: The headline counted checks\nmeasures:\n  - label: Checks counted\n    before: zzbefore\n    after: none\nchecks:\n  - passed: true\n    measured: zzmeasured\n---\n\n${sentence}\n`;

const CASES = {
  'src/content/fixes/mp-950.md': entry('The WebMCP headline counted only the checks that applied, utilising one total.'),
  'src/content/fixes/mp-951.md': entry('The headline counted the six as unpassed.'),
};

test("the check answers as the site's cspell command does, on an accepted and a refused entry", async () => {
  const ours: Record<string, string[]> = {};
  for (const [file, text] of Object.entries(CASES)) ours[file] = (await unknownWords(file, text, real())).map((u) => u.word);
  assert.deepEqual(ours, { 'src/content/fixes/mp-950.md': [], 'src/content/fixes/mp-951.md': ['unpassed'] });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cspell-cli-'));
  try {
    for (const file of [SPELLING_CONFIG_PATH, SPELLING_WORDS_PATH]) fs.copyFileSync(path.join(ROOT, file), path.join(dir, file));
    for (const [file, text] of Object.entries(CASES)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
    let output = '';
    try {
      execFileSync(process.execPath, [path.join(ROOT, 'node_modules/cspell/bin.mjs'), '--no-progress', '--no-summary', 'src/content/**/*.md'], {
        cwd: dir,
        encoding: 'utf8',
        stdio: 'pipe',
      });
    } catch (err) {
      output = (err as { stdout: string }).stdout;
    }
    const theirs = [...output.matchAll(/^(.+?\.md):\d+:\d+ - Unknown word \(([^)]+)\)/gm)].map((m) => `${m[1].replace(/\\/g, '/')} ${m[2]}`);
    assert.deepEqual(theirs, ['src/content/fixes/mp-951.md unpassed']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Steward runs the cspell engine the site's command runs", () => {
  const lock = JSON.parse(rootText('package-lock.json')).packages as Record<string, { version: string; dependencies?: Record<string, string> }>;
  const steward = JSON.parse(rootText('agents/steward/package.json')).dependencies['cspell-lib'];
  assert.equal(lock['node_modules/cspell'].dependencies?.['cspell-lib'], steward);
  assert.equal(lock['node_modules/cspell-lib'].version, steward);
  assert.equal(lock['agents/steward/node_modules/cspell-lib'], undefined);
});

test('a configuration that cannot load in the empty folder fails closed', async () => {
  const withWords = (extra: string): SpellingConfig => ({ ...SPELLING, words: `${SPELLING.words}${extra}` });
  const broken: Record<string, SpellingConfig> = {
    'a dictionary file under node_modules': withWords('dictionaryDefinitions:\n  - name: local\n    path: ./node_modules/a-dictionary/words.txt\ndictionaries:\n  - local\n'),
    'an imported package that is not installed': withWords('import:\n  - ./node_modules/a-dictionary/cspell-ext.json\n'),
    'an import of another file': { ...SPELLING, config: '{ "version": "0.2", "import": ["./cspell.shared.yaml", "./more.yaml"] }' },
    'text that is not a configuration': { ...SPELLING, config: '{ nope' },
    'a dictionary with no words': { ...SPELLING, words: 'version: "0.2"\nwords: []\n' },
  };
  for (const [name, spelling] of Object.entries(broken)) {
    await assert.rejects(
      unknownWords('src/content/fixes/mp-950.md', entry('Plain words.'), spelling),
      (err: unknown) => err instanceof ApplicationFailure && err.type === 'FixLogSpellingUnreadable' && err.nonRetryable === true,
      name,
    );
  }
});
