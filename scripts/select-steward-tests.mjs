#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const FULL_GLOB = 'tests/**/*.test.ts';
const STEWARD = 'agents/steward';

const FULL_EXACT = new Set([
  'package.json',
  'package-lock.json',
  `${STEWARD}/package.json`,
  '.github/workflows/ci.yml',
  'scripts/route-changes.sh',
  'scripts/select-steward-tests.mjs',
]);

export const UNREAD_FOLDERS = [`${STEWARD}/reviews/_scorecard/`, `${STEWARD}/lint/`];

export const UNTESTED_FILES = [
  '.env.example',
  'console.cmd',
  'eslint.config.mjs',
  'eslint-suppressions.json',
  'stylelint.config.mjs',
  'stylelint-suppressions.json',
].map((name) => `${STEWARD}/${name}`);

const TEST_FILE = /^tests\/.+\.test\.ts$/;
export const TEST_FILE_READERS = ['tests/lib/test-budget.test.ts', 'tests/workflows/bounded-workers.test.ts', 'tests/workflows/fixture-table.test.ts'];

export const DOCKERFILE = `${STEWARD}/Dockerfile`;
export const CHROME = 'tests/lib/agent-audit-deep-chrome.test.ts';
export const DOCKERFILE_START = 'tests/lib/dockerfile-start.test.ts';

export const FIXTURES_README = `${STEWARD}/tests/fixtures/histories/README.md`;
export const FIXTURES_README_READERS = ['tests/workflows/fixture-table.test.ts', 'tests/workflows/patch-branches.test.ts', 'tests/workflows/patch-markers.test.ts'];

export const SITE_FOLDERS = ['src/content/', 'src/data/'];
export const SITE_READERS = {
  'tests/activities/cspell-published.test.ts': ['src/content/'],
  'tests/activities/dictionary.test.ts': ['src/content/'],
  'tests/lib/agent-audit-checks.test.ts': ['src/data/'],
  'tests/lib/fix-log-rules.test.ts': ['src/content/'],
  'tests/lib/scorecard-aggregate.test.ts': ['src/data/'],
};

export const RULE_COPY_READERS = {
  'tests/lib/public-check.test.ts': ['src/lib/a2a-audit-skill.mjs'],
  'tests/lib/fix-log-rules.test.ts': ['src/content.config.ts', 'scripts/fix-log-entries.mjs', 'scripts/lib/fix-metadata.mjs'],
  'tests/lib/review-measure.test.ts': ['scripts/lib/style-diff.mjs'],
};

const posix = (p) => p.split(path.sep).join('/');
const REPO = path.resolve(import.meta.dirname, '..');

/**
 * @param {object} input
 * @param {string[]} input.changed
 * @param {string} [input.event]
 * @param {(file: string) => boolean} [input.exists]
 * @returns {{ mode: 'all' | 'list' | 'none', files: string[], reasons: string[] }}
 */
export function selectTests(input) {
  const all = (reason) => ({ mode: 'all', files: [], reasons: [reason] });
  if ((input.event ?? 'pull_request') !== 'pull_request') return all(`the event is ${input.event}, not a pull request`);

  const exists = input.exists ?? ((file) => fs.existsSync(path.join(REPO, file)));
  const paths = input.changed.map((p) => posix(p.trim())).filter(Boolean);
  const files = new Set();
  const reasons = [];
  const add = (test, reason) => {
    files.add(test);
    reasons.push(reason);
  };
  for (const p of paths) {
    if (FULL_EXACT.has(p)) return all(`${p} is shared by every test`);
    if (/^tsconfig.*\.json$/.test(path.posix.basename(p))) return all(`${p} sets the compiler options`);
    if (!p.startsWith(`${STEWARD}/`)) continue;
    const unread = UNREAD_FOLDERS.find((x) => p.startsWith(x));
    if (unread) {
      reasons.push(`no test reads ${unread} from disk (changed: ${p})`);
      continue;
    }
    if (p === FIXTURES_README) {
      for (const test of FIXTURES_README_READERS) add(test, `${test} reads ${FIXTURES_README}`);
      continue;
    }
    if (p === DOCKERFILE) {
      add(CHROME, `${CHROME} runs the browser that ${DOCKERFILE} ships`);
      add(DOCKERFILE_START, `${DOCKERFILE_START} reads the start command in ${DOCKERFILE}`);
      continue;
    }
    if (UNTESTED_FILES.includes(p)) {
      reasons.push(`no test reads ${p}`);
      continue;
    }
    const inner = p.slice(STEWARD.length + 1);
    if (path.posix.basename(p) === 'CLAUDE.md') continue;
    if (TEST_FILE.test(inner)) {
      if (exists(p)) add(inner, `${inner} changed`);
      for (const test of TEST_FILE_READERS) add(test, `${test} reads the test files (changed: ${p})`);
      continue;
    }
    if (inner.endsWith('.md') && !inner.startsWith('src/') && !inner.startsWith('tests/fixtures/')) continue;
    return all(`${p} is a Steward file`);
  }
  for (const folder of SITE_FOLDERS) {
    const hit = paths.find((p) => p.startsWith(folder));
    if (!hit) continue;
    const readers = Object.keys(SITE_READERS).filter((test) => SITE_READERS[test].includes(folder));
    for (const test of readers) add(test, `${test} reads ${folder} (changed: ${hit})`);
    if (readers.length === 0) reasons.push(`no test reads ${folder} (changed: ${hit})`);
  }
  for (const [test, sources] of Object.entries(RULE_COPY_READERS)) {
    const hit = paths.find((p) => sources.includes(p));
    if (hit) add(test, `${test} compares Steward's copy with ${hit}`);
  }
  if (files.size === 0) return { mode: 'none', files: [], reasons: [...reasons, 'no rule names a test for these files'] };
  return { mode: 'list', files: [...files].sort(), reasons };
}

function main() {
  const args = process.argv.slice(2);
  let event = 'pull_request';
  const changed = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--event') event = args[++i];
    else changed.push(args[i]);
  }
  if (changed.length === 0 && !process.stdin.isTTY) changed.push(...fs.readFileSync(0, 'utf8').split(/\r?\n/));
  const result = selectTests({ changed, event });
  for (const reason of result.reasons) console.error(`select-steward-tests: ${reason}`);
  console.log(result.mode === 'all' ? FULL_GLOB : result.files.join(' '));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.error(`select-steward-tests: ${error.stack ?? error}`);
    process.exit(1);
  }
}
