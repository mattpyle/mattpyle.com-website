import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * @param {string} root
 * @param {string[]} args
 * @param {string} [input]
 */
const git = (root, args, input) => execFileSync('git', args, { cwd: root, encoding: 'utf8', input, maxBuffer: 1 << 26 });

const list = (root, args) => git(root, args).split('\0').filter(Boolean);

/**
 * @param {string} cwd
 * @returns {{ refused: string } | { converted: string[], skipped: { path: string, reason: string }[] }}
 */
export function convert(cwd) {
  const root = git(cwd, ['rev-parse', '--show-toplevel']).trim();

  if (list(root, ['ls-files', '--unmerged', '-z']).length > 0) {
    return { refused: 'There is an unresolved merge. Finish or abort it, then run this again.' };
  }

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

  const hidden = new Set(
    list(root, ['ls-files', '-v', '-z'])
      .filter((entry) => entry[0] === 'S' || entry[0] !== entry[0].toUpperCase())
      .map((entry) => entry.slice(2))
  );

  try {
    git(root, ['update-index', '-q', '--refresh']);
  } catch {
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
    writeFileSync(full, readFileSync(full, 'latin1').replaceAll('\r\n', '\n'), 'latin1');
    converted.push(file.path);
    if (!edited.has(file.path)) unedited.push(file.path);
  }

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
