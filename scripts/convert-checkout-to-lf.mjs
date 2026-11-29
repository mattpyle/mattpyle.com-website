// Brings an existing checkout to the LF line endings `.gitattributes` pins. A fresh checkout is LF
// already; git does not rewrite the files an older one holds. Run it once per checkout or worktree:
//
//   node scripts/convert-checkout-to-lf.mjs
//
// It rewrites `\r\n` to `\n` in tracked files that `.gitattributes` makes LF, and changes nothing
// else: staged changes stay staged, unstaged edits keep their content, untracked files are not
// opened. `git rm --cached -r . && git reset --hard` would reach the same endings and destroy
// every uncommitted edit.
//
// What it will not convert, and names instead:
//   - a file committed with CRLF, which converting would turn into a change;
//   - a file git was told to ignore changes in (assume-unchanged, skip-worktree), because it cannot
//     see whether that file was edited;
//   - anything that is not a regular file.
// It refuses to run at all during an unresolved merge, and in a checkout whose `.gitattributes` pins
// no file to LF. Files git detects as binary are never touched.

import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** @param {string} root @param {string[]} args @param {string} [input] */
const git = (root, args, input) => execFileSync('git', args, { cwd: root, encoding: 'utf8', input, maxBuffer: 1 << 26 });

/** NUL-separated output as a list. */
const list = (root, args) => git(root, args).split('\0').filter(Boolean);

/**
 * @param {string} cwd any folder inside the checkout
 * @returns {{ refused: string } | { converted: string[], skipped: { path: string, reason: string }[] }}
 */
export function convert(cwd) {
  const root = git(cwd, ['rev-parse', '--show-toplevel']).trim();

  if (list(root, ['ls-files', '--unmerged', '-z']).length > 0) {
    return { refused: 'There is an unresolved merge. Finish or abort it, then run this again.' };
  }

  // Each line: `i/<eol> w/<eol> attr/<attributes>\t<path>`.
  const files = list(root, ['ls-files', '--eol', '-z']).map((line) => {
    const tab = line.indexOf('\t');
    const info = line.slice(0, tab);
    return {
      path: line.slice(tab + 1),
      index: info.match(/^i\/(\S*)/)[1],
      worktree: info.match(/\sw\/(\S*)/)[1],
      lf: /attr\/.*\beol=lf\b/.test(info),
    };
  });
  if (!files.some((file) => file.lf)) {
    return { refused: '.gitattributes pins no file to LF here. Update the checkout first.' };
  }

  // `git ls-files -v` marks assume-unchanged with a lower-case letter and skip-worktree with `S`.
  const hidden = new Set(
    list(root, ['ls-files', '-v', '-z'])
      .filter((entry) => entry[0] === 'S' || entry[0] !== entry[0].toUpperCase())
      .map((entry) => entry.slice(2))
  );

  // Refresh first, so a file that was only touched does not read as edited.
  try {
    git(root, ['update-index', '-q', '--refresh']);
  } catch {
    // It exits non-zero when a file does differ, which the next command reports.
  }
  const edited = new Set(list(root, ['diff', '--name-only', '-z']));

  const converted = [];
  const skipped = [];
  const unedited = [];
  for (const file of files) {
    if (!file.lf || (file.worktree !== 'crlf' && file.worktree !== 'mixed')) continue;
    const full = join(root, file.path);
    let reason;
    if (file.index === 'crlf' || file.index === 'mixed') reason = 'committed with CRLF';
    else if (hidden.has(file.path)) reason = 'marked assume-unchanged or skip-worktree';
    else if (!lstatSync(full).isFile()) reason = 'not a regular file';
    if (reason) {
      skipped.push({ path: file.path, reason });
      continue;
    }
    // latin1 maps every byte to one character, so nothing but the `\r` of a `\r\n` changes.
    writeFileSync(full, readFileSync(full, 'latin1').replaceAll('\r\n', '\n'), 'latin1');
    converted.push(file.path);
    if (!edited.has(file.path)) unedited.push(file.path);
  }

  // The index still holds the old file sizes, so git would list every converted file as modified.
  // Re-reading the unedited ones stages nothing, since their content is what the index has. The
  // edited ones are left alone, so an unstaged edit stays unstaged.
  if (unedited.length > 0) git(root, ['update-index', '-z', '--stdin'], unedited.map((path) => `${path}\0`).join(''));

  return { converted, skipped };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const result = convert(process.cwd());
  if ('refused' in result) {
    console.error(`Nothing converted. ${result.refused}`);
    process.exitCode = 1;
  } else {
    console.log(`Converted ${result.converted.length} files to LF.`);
    for (const { path, reason } of result.skipped) console.log(`Left as it is: ${path} (${reason})`);
  }
}
