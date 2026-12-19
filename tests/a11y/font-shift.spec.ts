import { test, expect } from '@playwright/test';

declare global {
  interface Window {
    __layoutShift?: number;
  }
}

const FONT_DELAY_MS = 1500;
const MAX_SHIFT = 0.05;
const POST = '/writing/hello-world/';

test.use({ viewport: { width: 1280, height: 900 } });

test('a post does not shift when its web fonts arrive late', async ({ page }) => {
  await page.route('**/*.woff2', async route => {
    await new Promise(resolve => setTimeout(resolve, FONT_DELAY_MS));
    await route.continue();
  });
  await page.addInitScript(() => {
    window.__layoutShift = 0;
    new PerformanceObserver(list => {
      for (const entry of list.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean })[]) {
        if (!entry.hadRecentInput) window.__layoutShift = (window.__layoutShift ?? 0) + entry.value;
      }
    }).observe({ type: 'layout-shift', buffered: true });
  });
  await page.goto(POST, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
  const shift = await page.evaluate(() => window.__layoutShift ?? 0);
  expect(shift).toBeLessThanOrEqual(MAX_SHIFT);
});
