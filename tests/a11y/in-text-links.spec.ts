import { test, expect, type Page } from '@playwright/test';
import { RETRO_ROUTES } from '../../scripts/lib/retro-routes.mjs';
import { installPageLoadCounter, gotoSettled } from './helpers/settle';

const IN_TEXT_LINK = '.prose a, .text-links a';

const ROUTES_WITH_IN_TEXT_LINKS = ['/about', '/argus', '/steward', '/webmcp', '/changelog/public-scorecard/', '/writing/accessibility-and-ai/'];

const APPEARANCES = ['modern', 'retro'] as const;

test.beforeEach(async ({ page }) => {
  await installPageLoadCounter(page);
});

async function open(page: Page, path: string, appearance: (typeof APPEARANCES)[number]): Promise<void> {
  await page.addInitScript(chosen => {
    try {
      localStorage.setItem('mattpyle:appearance', chosen);
    } catch {
    }
  }, appearance);
  await gotoSettled(page, path);
  const html = expect(page.locator('html'));
  if (appearance === 'retro') await html.toHaveAttribute('data-appearance', 'retro');
  else await html.not.toHaveAttribute('data-appearance', 'retro');
}

function linksWithoutUnderline(page: Page): Promise<{ count: number; bare: string[] }> {
  return page.evaluate(selector => {
    const links = Array.from(document.querySelectorAll<HTMLAnchorElement>(selector));
    const bare = links
      .filter(link => !getComputedStyle(link).textDecorationLine.includes('underline'))
      .map(link => `${link.closest('[class]')?.className ?? ''} > a "${link.textContent?.trim().slice(0, 40)}"`);
    return { count: links.length, bare };
  }, IN_TEXT_LINK);
}

for (const appearance of APPEARANCES) {
  for (const path of RETRO_ROUTES) {
    test(`${path} (${appearance}): every link inside running text is underlined, not marked by colour alone`, async ({ page }) => {
      await open(page, path, appearance);
      const { count, bare } = await linksWithoutUnderline(page);
      if (ROUTES_WITH_IN_TEXT_LINKS.includes(path)) {
        expect(count, `${path} should hold at least one link in running text`).toBeGreaterThan(0);
      }
      expect(bare, `links in running text with no underline on ${path}`).toEqual([]);
    });
  }
}
