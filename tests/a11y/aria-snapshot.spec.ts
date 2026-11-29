import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { test, expect } from '@playwright/test';

import { mergeAriaGolden } from '../../scripts/lib/merge-aria-golden.mjs';
import { PAGES, type PageSpec } from './helpers/pages';
import { installPageLoadCounter, gotoSettled } from './helpers/settle';

/**
 * A committed accessibility-tree golden per template.
 *
 * This is the check most likely to be more trouble than it is worth, and the
 * design below is the compromise the card asks for: PRUNE THE CONTENT, KEEP THE
 * TEMPLATE. An unpruned body snapshot fails on every new post, every changelog
 * entry and every scorecard run, which makes it a change detector rather than a
 * check. Pruned to chrome plus one representative row of each list, it guards
 * exactly what a template snapshot should guard: landmarks, headings, roles,
 * accessible names, and the shape of a row.
 *
 * The pruning is per-page and declared in helpers/pages.ts, so what is being
 * ignored is legible in review rather than buried in a regex.
 *
 * REDACT CONTENT, NEVER A COUNT. Redaction replaces a subtree's text with `·`,
 * which asserts nothing about it: a region redacted to `·` still matches when it
 * renders empty, or loses the number that was its whole point. That is fine for
 * a post title, which is content the template does not owe the reader; it is
 * wrong for "showing X of Y", an entry count, or a score, where the number IS
 * the behaviour under test. Those stay in the golden as a regex — `/showing \d+
 * of \d+/` — so the shape is pinned and the value is free. Checked by breaking
 * it: blanking the changelog pager's count fails `changelog-index`, which a
 * `·` redaction did not.
 *
 * Update a golden with `npm run a11y:golden -- <template>`. It keeps every line that still
 * matches the page and writes the changed and new lines as plain text (the rules are in
 * scripts/lib/merge-aria-golden.mjs). Read the diff: a diff here means the accessibility tree
 * changed shape, and a line it rewrote may want its pattern written again by hand. They match as
 * a subset, so an ADDED element never fails one, and the command is what records it.
 *
 * Avoid `--update-snapshots`. Playwright rewrites the file from its own rendering of the page: it
 * replaces hand-written regexes with today's values, turns other numbers into `\d+`, and writes
 * dates too tight, such as `/\d+ Aug \d+/`.
 *
 * Tagged @golden because the `guard` job in .github/workflows/a11y.yml drops
 * this family and the `axe-playwright` job runs it, on every pull request that
 * reaches the built site: a change that moves a golden updates it in the same
 * pull request. They match as a subset rather than an exact tree, so an added
 * element never fails one. The tag is the filter, so a new spec file joins the
 * guard by default.
 */

test.beforeEach(async ({ page }) => {
  await installPageLoadCounter(page);
});

const REDACTED = '·';

// Set by scripts/update-golden.mjs: the one template whose golden is merged instead of asserted.
const UPDATE_GOLDEN = process.env.UPDATE_GOLDEN;

/** The merge mode. Same page, same pruning and same tree the assertion reads. */
async function updateGolden(page: import('@playwright/test').Page, name: string): Promise<void> {
  const file = fileURLToPath(new URL(`./__snapshots__/${name}.aria.yml`, import.meta.url));
  const result = mergeAriaGolden(readFileSync(file, 'utf8'), await page.locator('body').ariaSnapshot());
  if (result.changed) writeFileSync(file, result.text);

  const { omittedPart, noValue, emptyText } = result.loose;
  console.log(
    [
      result.changed
        ? `${name}.aria.yml: ${result.added.length} line(s) written, ${result.removed.length} removed.`
        : `${name}.aria.yml: every line still matches the page. Not written.`,
      ...result.removed.map(line => `  - ${line}`),
      ...result.added.map(line => `  + ${line}`),
      ...(result.slashed.length
        ? [`Written with a /…/ value, which Playwright reads as a pattern: ${result.slashed.join(' | ')}`]
        : []),
      `${omittedPart + noValue + emptyText} line(s) kept under a looser form that does not check the whole line: ` +
        `${omittedPart} with no name or attribute, ${noValue} with no value, ${emptyText} with empty text.`,
    ].join('\n'),
  );
}

async function prune(page: import('@playwright/test').Page, spec: PageSpec): Promise<void> {
  await page.evaluate(
    ({ drop, keepFirst, redact, token }) => {
      for (const selector of drop ?? []) {
        document.querySelectorAll(selector).forEach(el => el.remove());
      }
      for (const selector of keepFirst ?? []) {
        Array.from(document.querySelectorAll(selector))
          .slice(1)
          .forEach(el => el.remove());
      }
      for (const selector of redact ?? []) {
        document.querySelectorAll(selector).forEach(root => {
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          const texts: Text[] = [];
          while (walker.nextNode()) texts.push(walker.currentNode as Text);
          for (const node of texts) {
            if (node.nodeValue && node.nodeValue.trim()) node.nodeValue = token;
          }
          // An aria-label carries the accessible name straight past the text
          // nodes — /scorecard's history rows build theirs from the numbers.
          const labelled = [root, ...Array.from(root.querySelectorAll('[aria-label]'))];
          for (const el of labelled) {
            if (el instanceof Element && el.hasAttribute('aria-label')) {
              el.setAttribute('aria-label', token);
            }
          }
          // An aria snapshot records a link's href, and inside a redacted row the
          // href is the post slug — content by another name.
          const linked = [root, ...Array.from(root.querySelectorAll('[href]'))];
          for (const el of linked) {
            if (el instanceof Element && el.hasAttribute('href')) el.setAttribute('href', '#');
          }
        });
      }
    },
    {
      drop: spec.snapshotDrop,
      keepFirst: spec.snapshotKeepFirst,
      redact: spec.snapshotRedact,
      token: REDACTED,
    },
  );
}

for (const spec of PAGES) {
  test(`${spec.name} (${spec.path}): accessibility tree matches the golden`, { tag: '@golden' }, async ({ page }) => {
    await gotoSettled(page, spec.path);
    await prune(page, spec);
    if (UPDATE_GOLDEN === spec.name) return updateGolden(page, spec.name);
    await expect(page.locator('body')).toMatchAriaSnapshot({
      name: `${spec.name}.aria.yml`,
    });
  });
}
