import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { test, expect } from '@playwright/test';

import { planGoldenUpdate } from '../../scripts/lib/merge-aria-golden.mjs';
import { PAGES, type PageSpec } from './helpers/pages';
import { installPageLoadCounter, gotoSettled } from './helpers/settle';

test.beforeEach(async ({ page }) => {
  await installPageLoadCounter(page);
});

const REDACTED = '·';

const UPDATE_GOLDEN = process.env.UPDATE_GOLDEN;

async function updateGolden(page: import('@playwright/test').Page, name: string): Promise<void> {
  const file = fileURLToPath(new URL(`./__snapshots__/${name}.aria.yml`, import.meta.url));
  const plan = planGoldenUpdate({
    name,
    path: `tests/a11y/__snapshots__/${name}.aria.yml`,
    golden: readFileSync(file, 'utf8'),
    tree: await page.locator('body').ariaSnapshot(),
  });
  if (!plan.ok) throw new Error(plan.error);
  if (plan.text !== null) writeFileSync(file, plan.text);
  console.log(plan.report);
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
          const labelled = [root, ...Array.from(root.querySelectorAll('[aria-label]'))];
          for (const el of labelled) {
            if (el instanceof Element && el.hasAttribute('aria-label')) {
              el.setAttribute('aria-label', token);
            }
          }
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
