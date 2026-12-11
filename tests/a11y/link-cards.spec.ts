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
  for (const path of ['/', '/404']) {
    test(`${path} (${appearance}): every link-card description starts at one x, so the descriptions line up from card to card`, async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 900 });
      await open(page, path, appearance);
      const lists = await page.locator('.link-cards').all();
      expect(lists.length, `no .link-cards on ${path}`).toBeGreaterThan(0);
      for (const list of lists) {
        const descriptions = await edges(list.locator('.link-card-desc'));
        expect(descriptions.length, 'a link-card list needs two cards to compare').toBeGreaterThan(1);
        expect(new Set(descriptions.map(box => box.left)).size, `description left edges ${descriptions.map(box => box.left).join(', ')}`).toBe(1);
      }
    });
  }
}
