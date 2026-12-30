import { test, expect, type Locator } from '@playwright/test';
import { installPageLoadCounter, gotoSettled } from './helpers/settle';

const WIDTHS = [1280, 390];
const PATHS = ['/', '/writing/accessibility-and-ai/'];

const viewportTop = (button: Locator) => button.evaluate(element => element.getBoundingClientRect().top);

for (const path of PATHS) {
  for (const width of WIDTHS) {
    test(`${path} (${width}px): the footer's appearance button stays where it was pressed`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await installPageLoadCounter(page);
      await gotoSettled(page, path);
      const button = page.getByRole('contentinfo').getByRole('button', { name: /^Switch to/ });
      await button.scrollIntoViewIfNeeded();

      for (const next of ['modern', 'retro']) {
        const before = await viewportTop(button);
        await button.press('Enter');
        await expect(button).toHaveText(`Switch to ${next} mode`);
        await expect.poll(async () => Math.abs((await viewportTop(button)) - before)).toBeLessThanOrEqual(2);
        await expect(button).toBeFocused();
      }
    });
  }
}
