import { test, expect, type Page } from '@playwright/test';
import { installPageLoadCounter, gotoSettled } from './helpers/settle';

const IMAGES = [
  { path: '/changelog/agent-signed-guestbook/', selector: '.hero img' },
  { path: '/writing/how-to-implement-webmcp-on-a-website/', selector: '.hero img' },
  { path: '/about/', selector: '.rail-photo' },
];

const SCREENS = [
  { name: 'phone', viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 },
  { name: 'desktop', viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 },
];

const LARGEST_USEFUL_RATIO = 1.5;

function widths(page: Page, selector: string) {
  return page.locator(selector).evaluate(async (img: HTMLImageElement) => {
    await img.decode();
    const file = new Image();
    file.src = img.currentSrc;
    await file.decode();
    const box = img.getBoundingClientRect();
    const drawn = Math.max(box.width, (box.height * file.naturalWidth) / file.naturalHeight);
    return { file: file.naturalWidth, screen: drawn * window.devicePixelRatio };
  });
}

for (const { name, viewport, deviceScaleFactor } of SCREENS) {
  test.describe(name, () => {
    test.use({ viewport, deviceScaleFactor });

    for (const { path, selector } of IMAGES) {
      test(`${path} sends a ${name} an image that fits its screen`, async ({ page }) => {
        await installPageLoadCounter(page);
        await gotoSettled(page, path);
        const { file, screen } = await widths(page, selector);
        expect(file, 'the image is wide enough to look sharp').toBeGreaterThanOrEqual(Math.floor(screen));
        expect(file, 'the image is not much wider than the screen can show').toBeLessThanOrEqual(screen * LARGEST_USEFUL_RATIO);
      });
    }
  });
}
