import { test, expect, type Page } from '@playwright/test';
import { installPageLoadCounter, gotoSettled } from './helpers/settle';

const ROWS = '[data-module="changelog-log"] .list-row';

test.beforeEach(async ({ page }) => {
  await installPageLoadCounter(page);
});

async function gotoChangelog(page: Page, appearance: 'modern' | 'retro', path = '/changelog/'): Promise<void> {
  await page.addInitScript((value) => {
    try {
      localStorage.setItem('mattpyle:appearance', value);
    } catch {
    }
  }, appearance);
  await gotoSettled(page, path);
  if (appearance === 'retro') await expect(page.locator('html')).toHaveAttribute('data-appearance', 'retro');
  else await expect(page.locator('html')).not.toHaveAttribute('data-appearance', 'retro');
}

for (const appearance of ['modern', 'retro'] as const) {
  for (const width of [390, 1280]) {
    test(`${appearance} at ${width}px: a type filter hides every row of another type`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await gotoChangelog(page, appearance);

      await page.locator('.filter-pill[data-value="launch"]').click();

      const rows = page.locator(ROWS);
      const types = await rows.evaluateAll(els => els.map(el => (el as HTMLElement).dataset.type));
      expect(types.filter(type => type === 'launch').length, 'the changelog has a launch entry').toBeGreaterThan(0);
      expect(types.filter(type => type !== 'launch').length, 'the changelog has an entry of another type').toBeGreaterThan(0);

      for (const [index, type] of types.entries()) {
        const row = rows.nth(index);
        if (type === 'launch') await expect(row).toBeVisible();
        else await expect(row, `a filtered-out ${type} row is still on screen`).toBeHidden();
      }
    });
  }
}
