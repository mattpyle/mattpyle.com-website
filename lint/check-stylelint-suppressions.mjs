import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import stylelint from 'stylelint';

const files = process.argv[2] ?? 'src/**/*.{css,astro}';
const tracked = 'stylelint-suppressions.json';
const dir = mkdtempSync(join(tmpdir(), 'stylelint-suppressions-'));
const pruned = join(dir, tracked);

try {
  copyFileSync(tracked, pruned);
  await stylelint.lint({ files, suppressAll: true, suppressLocation: pruned });

  const found = JSON.parse(readFileSync(pruned, 'utf8'));
  const recorded = JSON.parse(readFileSync(tracked, 'utf8'));
  const stale = Object.entries(recorded).flatMap(([file, rules]) =>
    Object.entries(rules)
      .filter(([rule, { count }]) => found[file]?.[rule]?.count !== count)
      .map(([rule, { count }]) => `${file} ${rule}: ${count} recorded, ${found[file]?.[rule]?.count ?? 0} found`),
  );

  if (stale.length > 0) {
    console.error(
      `${tracked} records more problems than Stylelint finds. Run: npx stylelint "${files}" --suppress=comment-pattern\n${stale.join('\n')}`,
    );
    process.exitCode = 1;
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
