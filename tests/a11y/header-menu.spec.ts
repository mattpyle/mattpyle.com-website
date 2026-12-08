import { test, expect, type Page } from '@playwright/test';
import { installPageLoadCounter, gotoSettled } from './helpers/settle';

test.use({ viewport: { width: 390, height: 844 } });

test.beforeEach(async ({ page }) => {
  await installPageLoadCounter(page);
});

async function openAboutPage(page: Page, appearance: 'modern' | 'retro') {
  await page.addInitScript(mode => localStorage.setItem('mattpyle:appearance', mode), appearance);
  await gotoSettled(page, '/about/');
  const html = page.locator('html');
  if (appearance === 'retro') await expect(html).toHaveAttribute('data-appearance', 'retro');
  else await expect(html).not.toHaveAttribute('data-appearance', 'retro');
  const menu = page.locator('details.nav-more');
  return {
    menu,
    summary: menu.locator('summary'),
    panelLinks: menu.locator('.nav-panel-link:visible'),
  };
}

for (const appearance of ['modern', 'retro'] as const) {
  test(`${appearance}: a click outside closes the more menu`, async ({ page }) => {
    const { menu, summary } = await openAboutPage(page, appearance);
    await summary.click();
    await expect(menu).toHaveAttribute('open', '');

    const wordmark = (await page.locator('[data-module="site-header"] .wordmark').boundingBox())!;
    await page.mouse.click(wordmark.x + wordmark.width + 4, wordmark.y + wordmark.height / 2);

    await expect(menu).not.toHaveAttribute('open');
    await expect(page).toHaveURL(/\/about\/$/);
  });

  test(`${appearance}: a scroll closes the more menu`, async ({ page }) => {
    const { menu, summary } = await openAboutPage(page, appearance);
    await summary.click();
    await expect(menu).toHaveAttribute('open', '');

    await page.mouse.wheel(0, 300);

    await expect(menu).not.toHaveAttribute('open');
  });

  test(`${appearance}: focus leaving closes the more menu, focus moving inside does not`, async ({ page }) => {
    const { menu, summary, panelLinks } = await openAboutPage(page, appearance);
    await summary.focus();
    await page.keyboard.press('Enter');
    await expect(menu).toHaveAttribute('open', '');

    await page.keyboard.press('Tab');
    await expect(panelLinks.first()).toBeFocused();
    await expect(menu).toHaveAttribute('open', '');

    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Shift+Tab');

    await expect(menu).not.toHaveAttribute('open');
    expect(await page.evaluate(() => window.scrollY), 'the page scrolled, so the focus move is not proven').toBe(0);
  });

  test(`${appearance}: Escape closes the more menu and returns focus to its summary`, async ({ page }) => {
    const { menu, summary, panelLinks } = await openAboutPage(page, appearance);
    await summary.focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Tab');
    await expect(panelLinks.first()).toBeFocused();

    await page.keyboard.press('Escape');

    await expect(menu).not.toHaveAttribute('open');
    await expect(summary).toBeFocused();
  });
}
