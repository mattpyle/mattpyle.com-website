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

test('"all" puts back the count the server rendered, which on a later page is a running total', async ({ page }) => {
  const runningTotal = '35';
  await page.route('**/changelog/', async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace(/(class="pager-shown"[^>]*>)\d+</, `$1${runningTotal}<`);
    await route.fulfill({ response, body });
  });
  await gotoChangelog(page, 'modern');

  const count = page.locator('.pager-shown');
  await expect(count).toHaveText(runningTotal);

  await page.locator('.filter-pill[data-value="launch"]').click();
  const launches = await page.locator(ROWS).evaluateAll(els => els.filter(el => !(el as HTMLElement).hidden).length);
  await expect(count).toHaveText(String(launches));

  await page.locator('.filter-pill[data-value="all"]').click();
  await expect(count, '"all" counted this page\'s rows instead of restoring the server\'s total').toHaveText(runningTotal);
});

test('a ?type= link opens the changelog filtered, and a filter writes ?type= back', async ({ page }) => {
  await gotoChangelog(page, 'modern', '/changelog/?type=launch');

  await expect(page.locator('.filter-pill[data-value="launch"]'), 'the ?type= link opened unfiltered').toHaveAttribute('aria-checked', 'true');
  const shown = await page.locator(ROWS).evaluateAll(els =>
    els.filter(el => !(el as HTMLElement).hidden).map(el => (el as HTMLElement).dataset.type),
  );
  expect(shown.length).toBeGreaterThan(0);
  expect(new Set(shown)).toEqual(new Set(['launch']));

  await page.locator('.filter-pill[data-value="feature"]').click();
  expect(new URL(page.url()).searchParams.get('type')).toBe('feature');

  await page.locator('.filter-pill[data-value="all"]').click();
  expect(new URL(page.url()).searchParams.has('type')).toBe(false);
});
