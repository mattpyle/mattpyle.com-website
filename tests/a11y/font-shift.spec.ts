import { test, expect } from '@playwright/test';

const FONT_DELAY_MS = 1500;
const MAX_WIDTH_CHANGE_PX = 1;
const POST = '/writing/hello-world/';
const BOXES = ['.entry-header-title', '.entry-header-lead'];

test.use({ viewport: { width: 1280, height: 900 } });

test('the post title and lead keep their width when the web fonts arrive', async ({ page }) => {
  await page.route('**/*.woff2', async route => {
    await new Promise(resolve => setTimeout(resolve, FONT_DELAY_MS));
    await route.continue();
  });
  await page.goto(POST, { waitUntil: 'commit' });
  await page.locator(BOXES[0]).waitFor();
  const widths = () => page.evaluate(selectors => selectors.map(selector => document.querySelector(selector)!.getBoundingClientRect().width), BOXES);
  const held = await widths();
  await page.evaluate(() => document.fonts.ready);
  await page.waitForLoadState('load');
  const loaded = await widths();
  BOXES.forEach((_, index) => {
    expect(Math.abs(loaded[index] - held[index])).toBeLessThanOrEqual(MAX_WIDTH_CHANGE_PX);
  });
});
