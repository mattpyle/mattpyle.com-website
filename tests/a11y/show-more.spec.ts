import { test, expect } from '@playwright/test';

import { installPageLoadCounter, gotoSettled } from './helpers/settle';

test('/scorecard shows five previous runs until the reader asks for the rest', async ({ page }) => {
  await installPageLoadCounter(page);
  await gotoSettled(page, '/scorecard');
  const runs = page.getByRole('table', { includeHidden: false }).locator('tbody').getByRole('row');
  const button = page.getByRole('button', { name: /^Show \d+ more$/ });
  await expect(runs).toHaveCount(5);
  const more = Number((await button.textContent())?.match(/\d+/)?.[0]);

  await button.focus();
  await page.keyboard.press('Enter');
  await expect(runs).toHaveCount(5 + more);
  const fewer = page.getByRole('button', { name: 'Show top 5', expanded: true });
  await expect(fewer).toBeFocused();

  await page.keyboard.press('Enter');
  await expect(runs).toHaveCount(5);
  await expect(button).toBeInViewport();
});

test.describe('without scripting', () => {
  test.use({ javaScriptEnabled: false });

  test('/scorecard lists every previous run', async ({ page }) => {
    await page.goto('/scorecard/');
    expect(await page.locator('#scorecard-runs tbody tr:visible').count()).toBeGreaterThan(5);
    await expect(page.getByRole('button', { name: /^Show \d+ more$/ })).toHaveCount(0);
  });
});
