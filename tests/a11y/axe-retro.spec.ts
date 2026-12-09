import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import type { Result } from 'axe-core';
import { installPageLoadCounter, gotoSettled } from './helpers/settle';
import { RETRO_ROUTES } from '../../scripts/lib/retro-routes.mjs';

const ROUTES = RETRO_ROUTES;

const STORED_AGENT_ENTRY = [
  {
    number: 6,
    name: 'the retro axe audit',
    message: 'A stored entry, so the script-built rows are what gets scanned.',
    date: '02 AUG 2026',
    iso: '2026-08-02',
    source: 'agent',
  },
];

async function gotoRetro(
  page: Page,
  path: string,
  options: { guestbook?: unknown } = {},
): Promise<void> {
  await page.addInitScript(guestbook => {
    try {
      localStorage.setItem('mattpyle:appearance', 'retro');
      if (guestbook) localStorage.setItem('mattpyle:guestbook', JSON.stringify(guestbook));
    } catch {
    }
  }, options.guestbook ?? null);
  await gotoSettled(page, path);
  await expect(page.locator('html')).toHaveAttribute('data-appearance', 'retro');
}

async function scan(page: Page): Promise<Result[]> {
  const { violations } = await new AxeBuilder({ page }).analyze();
  return violations;
}

function report(violations: Result[], label: string): string {
  return (
    `axe found ${violations.length} violation(s) on ${label}:\n` +
    violations
      .map(v => {
        const nodes = v.nodes
          .map(n => `      - ${n.target.join(' ')}\n        ${(n.failureSummary ?? '').replace(/\n/g, '\n        ')}`)
          .join('\n');
        return `  ${v.id} (${v.impact ?? 'unknown'}): ${v.help}\n    ${v.helpUrl}\n${nodes}`;
      })
      .join('\n')
  );
}

async function expectClean(page: Page, label: string): Promise<void> {
  const violations = await scan(page);
  expect(violations.map(v => v.id), report(violations, label)).toEqual([]);
}

test.beforeEach(async ({ page }) => {
  await installPageLoadCounter(page);
});

for (const path of ROUTES) {
  test(`retro: axe is clean on ${path}`, { tag: '@axe' }, async ({ page }) => {
    await gotoRetro(page, path, path === '/' ? { guestbook: STORED_AGENT_ENTRY } : {});
    await expectClean(page, `${path} (retro)`);
  });
}

test('retro: axe is clean on the guest book error state', { tag: '@axe' }, async ({ page }) => {
  await gotoRetro(page, '/', { guestbook: STORED_AGENT_ENTRY });

  await page.locator('[data-gb-message]').fill('A message with no signature.');
  await page.locator('[data-gb-submit]').click();
  await expect(page.locator('[data-gb-name-error]')).toBeVisible();
  await expect(page.locator('[data-gb-name]')).toHaveAttribute('aria-invalid', 'true');

  await expectClean(page, 'the guest book error state (retro)');
});

test('retro: axe is clean on the guest book confirmation', { tag: '@axe' }, async ({ page }) => {
  await gotoRetro(page, '/', { guestbook: STORED_AGENT_ENTRY });

  await page.locator('[data-gb-name]').fill('the retro axe audit');
  await page.locator('[data-gb-message]').fill('Signed so the confirmation is on the page.');
  await page.locator('[data-gb-submit]').click();
  await expect(page.locator('[data-gb-confirm]')).toBeVisible();
  await expect(page.locator('[data-module="guestbook"] .gb-badge--new')).toHaveCount(1);

  await expectClean(page, 'the guest book confirmation (retro)');
});

test('retro: axe is clean on the filed webmaster note', { tag: '@axe' }, async ({ page }) => {
  await gotoRetro(page, '/', { guestbook: STORED_AGENT_ENTRY });

  await page.locator('[data-wm-input]').fill('Filed so the filing card is on the page.');
  await page.locator('[data-wm-submit]').click();
  await expect(page.locator('[data-wm-filed]')).toBeVisible();
  await expect(page.locator('[data-wm-form]')).toBeHidden();

  await expectClean(page, 'the filed webmaster note (retro)');
});
