import { test, expect, type Locator, type Page } from '@playwright/test';
import { installPageLoadCounter, gotoSettled } from './helpers/settle';

const APPEARANCES = ['modern', 'retro'] as const;

test.beforeEach(async ({ page }) => {
  await installPageLoadCounter(page);
});

async function open(page: Page, path: string, appearance: (typeof APPEARANCES)[number]): Promise<void> {
  await page.addInitScript(mode => {
    try {
      localStorage.setItem('mattpyle:appearance', mode);
    } catch {
    }
  }, appearance);
  await gotoSettled(page, path);
  const html = page.locator('html');
  if (appearance === 'retro') await expect(html).toHaveAttribute('data-appearance', 'retro');
  else await expect(html).not.toHaveAttribute('data-appearance', 'retro');
}

function edges(elements: Locator): Promise<{ left: number; width: number }[]> {
  return elements.evaluateAll(all =>
    all.map(element => {
      const box = element.getBoundingClientRect();
      return { left: Math.round(box.left), width: Math.round(box.width) };
    }),
  );
}

for (const appearance of APPEARANCES) {
  for (const width of [1280, 390]) {
    test(`/ (${appearance}, ${width}px): every gate bar has one left edge and one width, so equal scores draw equal lengths`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await open(page, '/', appearance);
      const bars = await edges(page.locator('.gate-bar'));
      expect(bars.length, 'the scorecard panel needs two gates to compare').toBeGreaterThan(1);
      const tracks = new Set(bars.map(box => `${box.left}/${box.width}`));
      expect(tracks.size, `gate bar left/width ${[...tracks].join(', ')}`).toBe(1);
    });
  }
}
