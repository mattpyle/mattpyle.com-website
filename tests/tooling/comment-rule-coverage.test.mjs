import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { ESLint } from 'eslint';
import stylelint from 'stylelint';
import { stylelintCommentPattern } from '../../lint/comment-allow-list.mjs';
import { GENERATED } from '../../lint/scope.mjs';
import { compileTokens } from '../../scripts/build-tokens.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CODE = ['*.astro', '*.ts', '*.mts', '*.cts', '*.tsx', '*.mjs', '*.js', '*.cjs', '*.jsx'];
const STYLES = ['*.css', '*.astro'];

const manifest = (folder) => JSON.parse(readFileSync(path.join(ROOT, folder, 'package.json'), 'utf8'));
const WORKSPACES = manifest('.').workspaces;

function trackedByPackage(patterns) {
  const tracked = execFileSync('git', ['ls-files', '-z', '--', ...patterns], { cwd: ROOT, encoding: 'utf8' })
    .split('\0')
    .filter((file) => file && !GENERATED.includes(file));
  return ['.', ...WORKSPACES].map((folder) => {
    const cwd = path.join(ROOT, folder);
    const files = tracked
      .filter((file) => (WORKSPACES.find((workspace) => file.startsWith(`${workspace}/`)) ?? '.') === folder)
      .map((file) => path.posix.relative(folder, file));
    return { folder, cwd, files };
  });
}

function lintTargets(folder, linter) {
  const command = manifest(folder)
    .scripts.lint.split('&&')
    .map((part) => part.trim().match(/"[^"]*"|\S+/g))
    .find(([name]) => name === linter);
  const args = command.slice(1);
  return args
    .filter((arg, index) => !arg.startsWith('--') && !['--config', '--max-warnings'].includes(args[index - 1]))
    .map((arg) => arg.replaceAll('"', ''));
}

const named = (folder, file) => path.posix.join(folder, file);
const relative = (cwd, file) => path.relative(cwd, file).split(path.sep).join('/');

test('every tracked code file is under the ESLint comment rule, and its lint script lints it', async () => {
  const outside = [];
  for (const { folder, cwd, files } of trackedByPackage(CODE)) {
    const eslint = new ESLint({ cwd, ruleFilter: () => false });
    const results = await eslint.lintFiles(lintTargets(folder, 'eslint'));
    const linted = new Set(results.map((result) => relative(cwd, result.filePath)));
    for (const file of files) {
      const config = await eslint.calculateConfigForFile(file);
      const on = config?.rules?.['comments/comment-allow-list']?.[0] === 2;
      if (!on || config.linterOptions.noInlineConfig !== true) outside.push(`${named(folder, file)}: rule off`);
      else if (!linted.has(file)) outside.push(`${named(folder, file)}: no lint script lints it`);
    }
  }
  assert.deepEqual(outside, []);
});

test('every tracked style file is under the Stylelint comment rule, and its lint script lints it', async () => {
  const outside = [];
  for (const { folder, cwd, files } of trackedByPackage(STYLES)) {
    if (files.length === 0) continue;
    const { results } = await stylelint.lint({ cwd, files: lintTargets(folder, 'stylelint') });
    const linted = new Set(results.filter((result) => !result.ignored).map((result) => relative(cwd, result.source)));
    for (const file of files) {
      const config = await stylelint.resolveConfig(path.join(cwd, file), { cwd });
      const pattern = config?.rules?.['comment-pattern']?.[0];
      const on = String(pattern) === String(stylelintCommentPattern) && config.ignoreDisables === true;
      if (!on) outside.push(`${named(folder, file)}: rule off`);
      else if (!linted.has(file)) outside.push(`${named(folder, file)}: no lint script lints it`);
    }
  }
  assert.deepEqual(outside, []);
});

test('each file skipped as generated is one build-tokens.mjs writes, and matches it', async () => {
  const written = await compileTokens();
  for (const file of GENERATED) assert.equal(readFileSync(path.join(ROOT, file), 'utf8'), written[file], file);
});
